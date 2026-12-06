"""t22 —— Wan2.2 TI2V 首帧生视频（非 H3 底盘：48 通道 latent + 4k+1 帧网格）。

配方来源（本机 Step0 探针已实测跑通，报告 _probe/out/probe_wan22_report.json）：
    diffusion_models/Wan2.2-TI2V-5B-Q4_K_M.gguf          gguf 量化，走 ComfyUI-GGUF 装载
    text_encoders/umt5_xxl_fp8_e4m3fn_scaled.safetensors  clip type = wan
    vae/wan2.2_vae.safetensors
    ModelSamplingSD3(shift 8.0 / multiplier 1000) -> 首帧编码进 latent 第 0 帧
    -> noise_mask 只放行后面待生成的帧

显存：整帧 decode 实测峰值 8.84 GiB，已经超过 8 GiB 卡的总量，
所以解码必须分块（tiled + temporal），不能走整帧。
"""

from __future__ import annotations

from .. import media, wan

from .tone_contract import tone

# 模型只写文件名，目录由 ComyFlash/models/config.json 的 model_dirs 决定。
# 历史：2026-11-25 本机把权重从 F: 迁到 E:（F 是 USB 机械盘 41 MB/s，E 是 NVMe），
# t21 迁完实测 1748.88s -> 55.88s（31 倍）；当时写死过绝对路径，已改回文件名。

_SIZES = {
    "16:9": [832, 480],
    "9:16": [480, 832],
    "1:1": [640, 640],
    "4:3": [704, 528],
    "3:4": [528, 704],
    "21:9": [960, 416],
}

TONE = tone({
    "id": "t22",
    "name": "Wan2.2 首帧生视频",
    "purpose": "给一张首帧，生成一段带运动的镜头；漫剧分镜的主力出片档。",
    "output": "video",
    "inputs": {"required": ["prompt", "image_in"], "optional": []},
    "prompt_format": {
        "required": True,
        "name": "Wan 运动描述",
        "instruction": (
            "一句话说清「谁在做什么 + 镜头怎么动」：主体动作、朝向、速度、"
            "摄影机（推/拉/摇/移/固定）、环境变化。不要写分镜编号或台词。"
            "画面里已有的东西不要重复描述外观，只说它接下来怎么动。"
        ),
    },
    "controls": {
        "prompt": {"default": None, "note": "运动描述"},
        "image_in": {"note": "首帧图，必须是绝对路径"},
        "resolution": {"default": "16:9", "note": "画布；显式 WxH 必须是 16 的倍数"},
        "duration": {"default": 2.0, "min": 0.5, "max": 5.0, "unit": "秒",
                     "note": "帧数会吸到 4k+1 网格，实际时长以 meta 里的 aligned_* 为准"},
        "seed": {"default": None, "note": "同 seed + 同首帧可复现"},
    },
    "advanced": {
        "steps": {"default": 8, "min": 2, "max": 40, "note": "探针 2 步已能出结构，8 步是画质档"},
        "cfg": {"default": 5.0, "min": 1.0, "max": 8.0},
        "sampler": {"default": "euler", "choices": ["euler", "res_multistep", "dpmpp_2m", "uni_pc"]},
        "scheduler": {"default": "simple", "choices": ["simple", "normal", "beta", "sgm_uniform"]},
        "shift": {"default": 8.0, "min": 1.0, "max": 20.0, "note": "ModelSamplingSD3 的 shift"},
        "lora_strength": {"default": 1.0, "min": 0.0, "max": 1.5},
    },
    "models": {
        "diffusion": "Wan2.2-TI2V-5B-Q4_K_M.gguf",
        "text_encoder": "umt5_xxl_fp8_e4m3fn_scaled.safetensors",
        "vae_video": "wan2.2_vae.safetensors",
    },
    "reserve_vram_gb": 1.0,
}, capability="image_to_video",
   sizes=_SIZES, grid=wan.SPATIAL_DOWNSCALE, max_pixels=960 * 960,
   min_explicit_edge=256, empty_alias="16:9", image_role="first_frame",
   image_items=(1, 1), image_note="首帧；会被缩放到目标画布（居中裁切）",
   temporal={"fps": wan.FPS, "frame_step": wan.FRAME_STEP, "frame_offset": wan.FRAME_OFFSET,
             "min_frames": 5, "max_frames": wan.MAX_FRAMES},
   presets={"draft": {"steps": 4, "cfg": 5.0, "sampler": "euler", "scheduler": "simple"},
            "quality": {"steps": 12, "cfg": 5.0, "sampler": "euler", "scheduler": "simple"}},
   hardware={"device": "cuda", "tested_vram_gib": 8, "tested_ram_gib": 32},
   tags=["wan", "video", "image_to_video"])


def play(run):
    first_frame = media.load_image(run.rt, run.image_paths[0])
    vae = run.vae("vae_video")

    clip = run.clip(clip_type=wan.CLIP_TYPE)
    positive, negative, latent = run.condition(
        wan.cond_i2v, clip, vae, run.prompt, wan.DEFAULT_NEGATIVE,
        run.width, run.height, run.frames, first_frame)

    model = wan.patch_sampling(run.with_lora(run.unet()), shift=float(run.params["shift"]))
    samples = run.sample(model, positive, latent, negative=negative, sigmas=None,
                         noise_mask=latent["noise_mask"])

    frames = run.decode_frames(vae, samples, tiled=True, tile=256, overlap=64,
                               temporal=True)
    if frames.shape[0] != run.frames:
        run.meta["frames_note"] = (f"解码得到 {frames.shape[0]} 帧，请求 {run.frames} 帧；"
                                   f"已按实际帧数落盘")
    return run.save_video(frames)
