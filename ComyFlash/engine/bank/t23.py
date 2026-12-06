"""t23 —— LTX-2.3 AV 首帧生视频（画面 + 声音同一次生成）。

与 t22（Wan2.2 TI2V，无声）的区别：一次采样同时产出视频与音频两条流，
latent 是 NestedTensor，解码后直接 mux 成带音轨的 mp4。

硬规则（写错必炸，来自 ComfyUI 侧源码）：
* 帧数必须是 8n+1（``(length-1)//8+1``）；
* 宽高必须是 32 的倍数；
* 文本编码器两个文件一起给，``CLIPType.LTXV``；
* sigmas 由 LTXVScheduler 公式算（``ltx.scheduler_sigmas``），不能用默认网格。
"""

from __future__ import annotations

from engine import ltx, media
from engine.bank.tone_contract import tone

# 模型只写文件名，目录由 ComyFlash/models/config.json 的 model_dirs 决定。
# 同一类别可以给一串目录（Wan 与 LTX 的权重可以放在不同盘上）。

# 全部宽高都是 32 的倍数（LTX 的 latent 是 height//32、width//32）
_SIZES = {
    "16:9": (832, 480),
    "9:16": (480, 832),
    "1:1": (640, 640),
    "4:3": (768, 576),
    "3:4": (576, 768),
    "21:9": (960, 416),
}

TONE = tone(
    {
        "id": "t23",
        "name": "LTX-2.3 音视频同生成",
        "purpose": "首帧图 + 文本 -> 带原生音轨的短视频（LTX-2.3 22B distilled）",
        "output": "video",
        "inputs": {"required": ["prompt", "image_in"]},
        "prompt_format": {
            "required": True,
            "name": "LTX-2.3 I2VA",
            "instruction": (
                "英文。写清主体动作、镜头运动、环境声与配乐意图；"
                "LTX 会把「声音描述」一并生成为音轨，所以对白/环境音要写成可听见的具体声源。"
            ),
        },
        "controls": {
            "prompt": {"note": "英文画面 + 声音描述"},
            "resolution": {"default": "9:16", "presets": list(_SIZES)},
            "duration": {"default": 2.0, "min": 0.5, "max": 5.0, "unit": "秒"},
            "seed": {},
        },
        "advanced": {
            "steps": {"default": 8, "min": 4, "max": 30,
                      "choices": [4, 6, 8, 12, 16, 20], "note": "distilled 版 8 步即可"},
            "cfg": {"default": 1.0, "min": 1.0, "max": 3.0, "note": "distilled 走 cfg=1（不带负向）"},
            "sampler": {"default": "euler_ancestral",
                        "choices": ["euler_ancestral", "euler", "res_multistep", "dpmpp_2m"]},
            "scheduler": {"default": "ltxv", "choices": ["ltxv"], "note": "sigmas 由 LTXVScheduler 公式算"},
            "max_shift": {"default": ltx.MAX_SHIFT, "min": 0.5, "max": 5.0},
            "base_shift": {"default": ltx.BASE_SHIFT, "min": 0.1, "max": 3.0},
            "i2v_strength": {"default": 1.0, "min": 0.0, "max": 1.0,
                             "note": "1.0 = 首帧完全锁定"},
            "negative_prompt": {"default": ltx.DEFAULT_NEGATIVE, "note": "cfg>1 时才生效"},
        },
        "models": {
            "diffusion": "ltx-2.3-22b-distilled-1.1-Q4_K_M.gguf",
            "text_encoder": [
                "gemma-3-12b-it-qat-UD-Q4_K_XL.gguf",
                "ltx-2.3-22b-distilled_embeddings_connectors.safetensors",
            ],
            "vae_video": "ltx-2.3-22b-distilled_video_vae.safetensors",
            "vae_audio": "ltx-2.3-22b-distilled_audio_vae.safetensors",
        },
        "reserve_vram_gb": 1.0,
    },
    capability="image_to_video",
    sizes=_SIZES,
    grid=32,
    max_pixels=960 * 960,
    min_explicit_edge=256,
    empty_alias="9:16",
    image_role="first_frame",
    image_items=(1, 1),
    image_note="首帧图：LTX 用它锁定第一帧，动作与声音从这一帧往后长",
    temporal={
        "fps": ltx.FPS,
        "frame_step": ltx.FRAME_STEP,
        "frame_offset": ltx.FRAME_OFFSET,
        "min_frames": ltx.MIN_FRAMES,
        "max_frames": ltx.MAX_FRAMES,
        "duration_policy": "round_then_ceil_to_grid",
    },
    presets={
        "draft": {"steps": 4, "cfg": 1.0},
        "quality": {"steps": 12, "cfg": 1.0},
    },
    hardware={"device": "cuda", "tested_vram_gib": 16, "tested_ram_gib": 48},
    latency_class="tens_of_seconds_to_minutes",
    formats=[".mp4", ".mov", ".mkv"],
    audio_required=True,
    tags=("ltx", "ltxv", "audio", "i2v"),
    prompt_guide="engine/skills/comfyflash/SKILL.md",
)


def play(run):
    rt = run.rt
    # LTX-AV 的混合形状权重会让 AIMDO 的权重预取崩（见 ltx.disable_prefetch），先关掉
    ltx.disable_prefetch(rt)

    first_frame = media.load_image(rt, run.image_paths[0])

    vae_video = run.vae("vae_video")
    vae_audio = run.vae("vae_audio")
    clip = run.clip(clip_type=ltx.CLIP_TYPE)

    steps = int(run.params["steps"])
    cfg = float(run.params["cfg"])
    max_shift = float(run.params["max_shift"])
    base_shift = float(run.params["base_shift"])
    strength = float(run.params["i2v_strength"])

    # 1) 视频 latent + 首帧；2) 音频 latent；3) 合成 AV nested
    video_latent = ltx.empty_video_latent(rt, run.width, run.height, run.frames)
    video_latent = ltx.i2v_inplace(rt, vae_video, first_frame, video_latent, strength)
    audio_latent = ltx.empty_audio_latent(rt, vae_audio, run.frames, ltx.FPS)
    av_latent = ltx.concat_av(rt, video_latent, audio_latent)

    # 4) 条件 + shift + sigma 网格
    negative_text = (run.params.get("negative_prompt") or "") if cfg > 1.0 else None
    positive, negative = run.condition(
        ltx.cond_text, clip, run.prompt, negative_text, ltx.FPS,
    )

    model = ltx.patch_sampling(
        run.unet(), max_shift=max_shift, base_shift=base_shift, latent=av_latent["samples"],
    )
    sigmas = ltx.scheduler_sigmas(
        rt, steps=steps, max_shift=max_shift, base_shift=base_shift,
        stretch=ltx.STRETCH, terminal=ltx.TERMINAL, latent=av_latent["samples"],
    )

    # 5) 采样（nested latent + nested noise_mask，guider 自己 pack/unpack）
    samples = run.sample(
        model, positive, av_latent,
        negative=negative if negative is not None else None,
        sigmas=sigmas,
        noise_mask=av_latent.get("noise_mask"),
        cfg=cfg, steps=steps,
        sampler=run.params["sampler"],
        scheduler=run.params["scheduler"],
    )

    # 6) 拆流解码
    video_out, audio_out = ltx.separate_av(rt, samples)
    frames = run.decode_frames(
        vae_video, video_out, tiled=True, tile=512, overlap=64, tile_t=64, temporal=True,
    )
    audio = run.decode_audio(vae_audio, audio_out) if audio_out.get("samples") is not None else None

    return run.save_video(frames, audio)
