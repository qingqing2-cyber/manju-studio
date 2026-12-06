"""engine.wan —— Wan2.2 TI2V 的零件（非 H3 底盘的第一套替换配方）。

与 h3.py 的分工一样：这里只放"这个模型族怎么拼"的纯函数，
Tone 只负责挑参数、调 run.sample / run.save_video。

对照来源（ComfyUI 原生实现，本文件不复制其代码，只按同样的数学在进程内重算）：
    comfy_extras/nodes_wan.py:1418   Wan22ImageToVideoLatent  首帧 -> 48 通道 latent + noise_mask
    comfy_extras/nodes_model_advanced.py       ModelSamplingSD3  shift 8.0 / multiplier 1000
    comfy/latent_formats.py:805       Wan22   48 通道 / 16 空间 / 4 时间
"""

from __future__ import annotations

CLIP_TYPE = "WAN"

# Wan2.2 的 VAE：16 倍空间压缩 + 4 倍时间压缩；latent 帧数 = (frames - 1) // 4 + 1
LATENT_CHANNELS = 48
SPATIAL_DOWNSCALE = 16
TEMPORAL_DOWNSCALE = 4
FRAME_STEP = TEMPORAL_DOWNSCALE          # 帧数必须落在 4k+1 网格
FRAME_OFFSET = 1
FPS = 24
MAX_FRAMES = 121                          # 5B TI2V 官方上限（5 秒 @ 24fps）

DEFAULT_NEGATIVE = (
    "blurry, low quality, jpeg artifacts, oversaturated, static image, watermark, "
    "subtitles, text, distorted hands, extra limbs, deformed face, messy background"
)


def latent_frames(frame_count: int) -> int:
    """像素帧数 -> latent 帧数。"""
    return (int(frame_count) - 1) // TEMPORAL_DOWNSCALE + 1


def align_frames(frame_count: int) -> int:
    """吸附到 4k+1 网格。"""
    n = max(FRAME_STEP + FRAME_OFFSET, int(frame_count))
    while (n - FRAME_OFFSET) % FRAME_STEP:
        n += 1
    return n


def i2v_latent(rt, vae, width: int, height: int, length: int, image):
    """首帧 -> 视频 latent + noise_mask（等价 Wan22ImageToVideoLatent）。

    ``image`` 是 media.load_image 给的 [1,H,W,3] float32。首帧编码后写进 latent
    第 0 帧、对应 mask 置 0，其余帧是待生成噪声。mask 必须单独返回：它进
    采样的 noise_mask，不是 latent 的附加字段。
    """
    torch = rt.torch
    device = rt.mm.intermediate_device()
    t = latent_frames(length)
    latent = torch.zeros([1, LATENT_CHANNELS, t, height // SPATIAL_DOWNSCALE,
                          width // SPATIAL_DOWNSCALE], device=device)
    mask = torch.ones([1, 1, t, height // SPATIAL_DOWNSCALE, width // SPATIAL_DOWNSCALE],
                      device=device)

    start = rt.utils.common_upscale(image[:1].movedim(-1, 1), width, height, "bilinear", "center")
    start = start.movedim(1, -1)[..., :3]
    encoded = vae.encode(start)
    latent[:, :, : encoded.shape[-3]] = encoded
    mask[:, :, : encoded.shape[-3]] *= 0.0

    fmt = rt._mod("comfy.latent_formats").Wan22()
    latent = fmt.process_out(latent) * mask + latent * (1.0 - mask)
    return {"samples": latent, "noise_mask": mask}


def encode_prompt(clip, prompt: str):
    return clip.encode_from_tokens_scheduled(clip.tokenize(prompt))


def cond_i2v(rt, clip, vae, prompt: str, negative: str, width: int, height: int,
             length: int, image):
    """一次算完三样：正条件、负条件、latent（首帧只编码一遍）。"""
    latent = i2v_latent(rt, vae, width, height, length, image)
    positive = encode_prompt(clip, prompt)
    negative_cond = encode_prompt(clip, negative or DEFAULT_NEGATIVE)
    return positive, negative_cond, latent


def patch_sampling(model, *, shift: float = 8.0, multiplier: float = 1000.0):
    """等价 ModelSamplingSD3：把 model_sampling 换成 flow matching + 指定 shift。

    Wan2.2 的 sigma 网格由 shift 决定；不换就会沿用底模的旧网格，画面发糊。
    """
    module = __import__("comfy.model_sampling", fromlist=["*"])
    advanced = type("WanSamplingAdvanced",
                    (module.ModelSamplingDiscreteFlow, module.CONST), {})
    patched = model.clone()
    original = patched.get_model_object("model_sampling")
    sampling = advanced(patched.model.model_config)
    sampling.set_parameters(shift=float(shift), multiplier=float(multiplier))
    if hasattr(original, "noise_scale"):
        sampling.set_noise_scale(original.noise_scale)
    patched.add_object_patch("model_sampling", sampling)
    return patched
