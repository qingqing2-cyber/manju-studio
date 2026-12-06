"""t21 —— MOSS-Image 文生图（非 H3 底盘：Flux2 128 通道 latent + qwen3.5-9b 编码器）。

配方来源（本机真跑通过的工坊 moss 模板，见 core/image-arch.js 注释）：
    diffusion_models/moss_image_sft_bf16.safetensors
    text_encoders/qwen3.5_9b_bf16.safetensors      clip type = moss_image
    vae/flux2-vae.safetensors
    EmptyFlux2LatentImage -> SkipLayerGuidanceDiTSimple(single_layers="22")
    -> KSampler(25 步 / cfg 2.5 / er_sde / simple)

与 H3 的差别只在"怎么拼"：latent 128 通道、shift 5.0 由 MOSSImage 的
sampling_settings 自动生效（不需要 ModelSamplingSD3），采样器走 er_sde。
"""

from __future__ import annotations

from .. import media, moss

from .tone_contract import tone

# 模型只写文件名：真正的目录由 ComyFlash/models/config.json 的 model_dirs 决定
# （同一个类别可以给一串目录，按顺序找）。这样换盘、换机器都不用改源码。
# 历史：2026-11-25 本机把权重从 F:（USB 机械盘 42-46 MB/s）迁到 E:（NVMe），
# 当时写死过绝对路径；开源发布前已改回相对文件名。

NEGATIVE = ("low quality, worst quality, blurry, jpeg artifacts, watermark, "
            "signature, text, extra fingers, deformed hands, bad anatomy")

_SIZES = {
    "1:1": [1024, 1024],
    "4:3": [1152, 864],
    "3:4": [864, 1152],
    "16:9": [1344, 768],
    "9:16": [768, 1344],
    "3:2": [1216, 832],
    "2:3": [832, 1216],
    "1k": [1024, 1024],
    "2k": [1536, 1536],
}

TONE = tone({
    "id": "t21",
    "name": "MOSS 文生图",
    "purpose": "用本机 MOSS-Image SFT 出一张图；分镜首帧、场景卡、道具卡都走这里。",
    "output": "image",
    "inputs": {"required": ["prompt"], "optional": []},
    "prompt_format": {
        "required": True,
        "name": "MOSS-Image 自然语言描述",
        "instruction": (
            "写一段完整的画面描述（英文更好），说清主体、动作、景别、光线、风格；"
            "要出现文字时用引号原样写出，MOSS 对画面内文字比 H3 更稳。"
        ),
    },
    "controls": {
        "prompt": {"default": None, "note": "画面描述"},
        "resolution": {"default": "1:1", "note": "画布；显式 WxH 必须是 16 的倍数"},
        "seed": {"default": None, "note": "同 seed + 同 prompt 复现同一张图"},
    },
    "advanced": {
        "steps": {"default": 25, "min": 4, "max": 60, "note": "官方 50 步更贴训练分布，25 步是速度档"},
        "cfg": {"default": 2.5, "min": 1.0, "max": 6.0, "note": "官方 3.0；低一点更听话，高一点更饱和"},
        "sampler": {"default": "er_sde", "choices": ["er_sde", "euler", "res_multistep", "dpmpp_2m"]},
        "scheduler": {"default": "simple", "choices": ["simple", "normal", "beta"]},
        # 工坊会把通道里的负面词传进来；不给就用 NEGATIVE 兜底。
        # 放在 advanced 里而不是 controls：resolve_advanced 才会把它填进 run.params。
        "negative_prompt": {"default": NEGATIVE, "note": "负面词；留空则用内置默认"},
    },
    "models": {
        "diffusion": "moss_image_sft_bf16.safetensors",
        "text_encoder": "qwen3.5_9b_bf16.safetensors",
        "vae_image": "flux2-vae.safetensors",
    },
}, capability="text_to_image",
   sizes=_SIZES, grid=moss.SPATIAL_DOWNSCALE, max_pixels=1536 * 1536,
   min_explicit_edge=256, empty_alias="1:1",
   presets={"speed": {"steps": 25, "cfg": 2.5, "sampler": "er_sde", "scheduler": "simple"},
            "official": {"steps": 50, "cfg": 3.0, "sampler": "euler", "scheduler": "simple"}},
   hardware={"device": "cuda", "tested_vram_gib": 24, "tested_ram_gib": 32},
   tags=["moss", "image", "text_to_image"])


def play(run):
    clip = run.clip(clip_type=moss.CLIP_TYPE)
    positive = moss.encode_prompt(clip, run.prompt)
    neg_text = run.params.get("negative_prompt") or NEGATIVE
    negative = moss.encode_prompt(clip, neg_text)

    model = moss.skip_layer_guidance(run.rt, run.unet())
    latent = moss.empty_latent(run.rt, run.width, run.height)

    samples = run.sample(model, positive, latent, negative=negative, sigmas=None)
    frames = run.decode_frames(run.vae("vae_image"), samples, tiled=True, tile=512, overlap=64)
    return run.save_image(frames[0])
