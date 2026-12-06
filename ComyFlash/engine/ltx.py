"""engine.ltx —— LTX-2.3 AV（音视频同生成）零件。

与 h3.py / wan.py / moss.py 同一层：只放"怎么算"，Tone 声明在 bank/t23.py。

硬规则（来自 ComfyUI 侧源码，写错必炸）：
* 帧数必须是 ``8n + 1``（``EmptyLTXVLatentVideo`` 用 ``(length-1)//8 + 1`` 算 latent 帧）；
* 宽高必须是 32 的倍数（``height // 32, width // 32``）；
* 文本编码器两个文件一起给（gemma3-12b gguf + embeddings_connectors safetensors），
  ``CLIPType.LTXV``；
* latent 是 ``NestedTensor((video, audio))``，采样前 ``CFGGuider`` 会自己 pack；
* sigmas 由 ``LTXVScheduler`` 的公式算，不能用 KSampler 的默认网格。

本模块顶层不 import torch（跟 h3.py 一致），需要时从 ``rt.torch`` 取。
"""

from __future__ import annotations

CLIP_TYPE = "LTXV"
LATENT_CHANNELS = 128
SPATIAL_DOWNSCALE = 32
TEMPORAL_DOWNSCALE = 8
FRAME_STEP = 8
FRAME_OFFSET = 1
FPS = 24
MAX_FRAMES = 121
MIN_FRAMES = 9

MAX_SHIFT = 2.05
BASE_SHIFT = 0.95
TERMINAL = 0.1
STRETCH = True

DEFAULT_NEGATIVE = (
    "worst quality, low quality, blurry, jittery, distorted, deformed, "
    "extra limbs, extra fingers, watermark, text, logo, subtitles, "
    "overexposed, underexposed, static frame, flicker"
)


def latent_frames(frame_count: int) -> int:
    """像素帧数 -> latent 时间帧数（8 倍时间下采样）。"""
    return (int(frame_count) - 1) // TEMPORAL_DOWNSCALE + 1


def align_frames(frame_count: int) -> int:
    """吸到 8n+1（向上取整，最小 MIN_FRAMES）。"""
    n = max(int(frame_count), MIN_FRAMES)
    rest = (n - FRAME_OFFSET) % FRAME_STEP
    return n if rest == 0 else n + (FRAME_STEP - rest)


def empty_video_latent(rt, width: int, height: int, length: int, batch_size: int = 1) -> dict:
    """与 ``EmptyLTXVLatentVideo`` 等价。"""
    torch = rt.torch
    latent = torch.zeros(
        [batch_size, LATENT_CHANNELS, latent_frames(length),
         int(height) // SPATIAL_DOWNSCALE, int(width) // SPATIAL_DOWNSCALE],
        device=rt.mm.intermediate_device(),
    )
    return {"samples": latent, "downscale_ratio_spacial": SPATIAL_DOWNSCALE}


def empty_audio_latent(rt, audio_vae, frames_number: int, frame_rate: float,
                       batch_size: int = 1) -> dict:
    """与 ``LTXVEmptyLatentAudio`` 等价（长度按音频 VAE 的 latents_per_second 算）。"""
    torch = rt.torch
    first_stage = audio_vae.first_stage_model
    z_channels = int(audio_vae.latent_channels)
    freq = int(first_stage.latent_frequency_bins)
    count = int(first_stage.num_of_latents_from_frames(int(frames_number), float(frame_rate)))
    samples = torch.zeros(
        (batch_size, z_channels, max(count, 1), freq),
        device=rt.mm.intermediate_device(),
    )
    return {"samples": samples, "type": "audio"}


def i2v_inplace(rt, vae, image, latent: dict, strength: float = 1.0) -> dict:
    """把首帧压进视频 latent 的第一帧，并给出 noise_mask（``LTXVImgToVideoInplace``）。

    ``image`` 是 ``[B, H, W, C]``（media.load_image 的格式）。
    """
    torch = rt.torch
    samples = latent["samples"].clone()
    _, height_scale, width_scale = vae.downscale_index_formula
    _, _, _, latent_h, latent_w = samples.shape
    width = latent_w * width_scale
    height = latent_h * height_scale

    if image.shape[1] != height or image.shape[2] != width:
        pixels = rt.utils.common_upscale(
            image.movedim(-1, 1), width, height, "bilinear", "center"
        ).movedim(1, -1)
    else:
        pixels = image
    encoded = vae.encode(pixels[:, :, :, :3])

    samples[:, :, : encoded.shape[2]] = encoded

    mask = latent.get("noise_mask")
    if mask is None:
        mask = torch.ones(
            (samples.shape[0], 1, samples.shape[2], 1, 1),
            dtype=torch.float32, device=samples.device,
        )
    else:
        mask = mask.clone()
    mask[:, :, : encoded.shape[2]] = 1.0 - float(strength)

    out = dict(latent)
    out["samples"] = samples
    out["noise_mask"] = mask
    return out


def concat_av(rt, video_latent: dict, audio_latent: dict) -> dict:
    """把视频/音频 latent 合成 AV NestedTensor（``LTXVConcatAVLatent``）。"""
    nested = rt._mod("comfy.nested_tensor")
    torch = rt.torch
    video = video_latent["samples"]
    audio = audio_latent["samples"]
    video_mask = video_latent.get("noise_mask")
    audio_mask = audio_latent.get("noise_mask")

    out = dict(video_latent)
    out.update(audio_latent)
    if video_mask is not None or audio_mask is not None:
        if video_mask is None:
            video_mask = torch.ones_like(video)
        if audio_mask is None:
            audio_mask = torch.ones_like(audio)
        out["noise_mask"] = nested.NestedTensor((video_mask, audio_mask))
    out["samples"] = nested.NestedTensor((video, audio))
    return out


def separate_av(rt, av_latent) -> tuple[dict, dict]:
    """AV NestedTensor 拆回 (视频 latent, 音频 latent)，与 ``LTXVSeparateAVLatent`` 等价。"""
    samples = av_latent["samples"] if isinstance(av_latent, dict) else av_latent
    streams = samples.unbind() if getattr(samples, "is_nested", False) else [samples]
    masks = None
    if isinstance(av_latent, dict) and getattr(av_latent.get("noise_mask"), "is_nested", False):
        masks = av_latent["noise_mask"].unbind()

    video = {"samples": streams[0]}
    audio = {"samples": streams[1] if len(streams) > 1 else None}
    if masks:
        video["noise_mask"] = masks[0]
        if len(masks) > 1:
            audio["noise_mask"] = masks[1]
    return video, audio


def _token_count(latent) -> int:
    import math

    if latent is None:
        return 4096
    shape = latent.shape if hasattr(latent, "shape") else tuple(latent)
    return int(math.prod(shape[2:]))


def shift_for(latent, *, max_shift: float = MAX_SHIFT, base_shift: float = BASE_SHIFT) -> float:
    """``ModelSamplingLTXV`` / ``LTXVScheduler`` 共用的 shift 公式。"""
    tokens = _token_count(latent)
    x1, x2 = 1024.0, 4096.0
    slope = (float(max_shift) - float(base_shift)) / (x2 - x1)
    return tokens * slope + (float(base_shift) - slope * x1)


def patch_sampling(model, *, max_shift: float = MAX_SHIFT, base_shift: float = BASE_SHIFT,
                   latent=None):
    """与 ``ModelSamplingLTXV`` 等价：按 latent token 数算 shift，换 FLUX 的 flow 采样。"""
    sampling = __import__("comfy.model_sampling", fromlist=["*"])
    shift = shift_for(latent, max_shift=max_shift, base_shift=base_shift)

    base = sampling.ModelSamplingFlux
    const = sampling.CONST

    class ModelSamplingAdvanced(base, const):
        pass

    patched = model.clone()
    original = patched.get_model_object("model_sampling")
    advanced = ModelSamplingAdvanced(patched.model.model_config)
    advanced.set_parameters(shift=shift)
    if hasattr(original, "noise_scale"):
        advanced.set_noise_scale(original.noise_scale)
    patched.add_object_patch("model_sampling", advanced)
    return patched


def scheduler_sigmas(rt, *, steps: int, max_shift: float = MAX_SHIFT,
                     base_shift: float = BASE_SHIFT, stretch: bool = STRETCH,
                     terminal: float = TERMINAL, latent=None):
    """与 ``LTXVScheduler`` 等价，返回 list[float]（供 sample_latent 用）。"""
    import math

    torch = rt.torch
    tokens = _token_count(latent)
    sigmas = torch.linspace(1.0, 0.0, int(steps) + 1)

    x1, x2 = 1024.0, 4096.0
    slope = (float(max_shift) - float(base_shift)) / (x2 - x1)
    sigma_shift = tokens * slope + (float(base_shift) - slope * x1)

    sigmas = torch.where(
        sigmas != 0,
        math.exp(sigma_shift) / (math.exp(sigma_shift) + (1 / sigmas - 1) ** 1),
        0,
    )

    if stretch:
        keep = sigmas != 0
        non_zero = sigmas[keep]
        one_minus = 1.0 - non_zero
        scale = one_minus[-1] / (1.0 - float(terminal))
        sigmas[keep] = 1.0 - (one_minus / scale)

    return [float(v) for v in sigmas.tolist()]


_PREFETCH_OFF = False


def disable_prefetch(rt):
    """关掉 AIMDO 的动态权重预取（LTX-AV 必须）。

    LTX-AV 的 transformer 里混着形状不同的 audio cross-attn 权重
    （如 4096x2816 = 11534336 元素），``comfy.model_prefetch.pin_modules``
    走 ``comfy.ops.cast_modules_with_vbar`` → ``interpret_gathered_like``
    时会按组内首个 shape 重解释整组权重，抛
    ``shape '[4096, 4096]' is invalid for input of size 11534336``。

    预取只影响搬运速度、不影响计算结果，所以把 ``make_prefetch_queue``
    降级为恒返回 None：``prefetch_queue_pop`` 拿到 None 就直接同步执行 core()。

    返回 True 表示本次真的关掉了（幂等，重复调用返回 False）。
    """
    global _PREFETCH_OFF
    if _PREFETCH_OFF:
        return False
    mp = rt._mod("comfy.model_prefetch")
    if not hasattr(mp, "_comfyflash_make_prefetch_queue"):
        mp._comfyflash_make_prefetch_queue = mp.make_prefetch_queue

    def _no_prefetch(*args, **kwargs):
        return None

    mp.make_prefetch_queue = _no_prefetch
    _PREFETCH_OFF = True
    return True


def encode_prompt(clip, prompt: str):
    """文本编码（LTXAVGemmaTokenizer 走 encode_from_tokens_scheduled）。"""
    tokens = clip.tokenize(prompt)
    return clip.encode_from_tokens_scheduled(tokens)


def cond_text(rt, clip, prompt: str, negative: str | None, frame_rate: float = FPS):
    """正向/负向条件，并把 frame_rate 写进 cond（``LTXVConditioning``）。"""
    h3 = __import__("engine.h3", fromlist=["set_cond_values"])

    positive = h3.set_cond_values(encode_prompt(clip, prompt), {"frame_rate": float(frame_rate)})
    if not negative:
        return positive, None
    uncond = h3.set_cond_values(encode_prompt(clip, negative), {"frame_rate": float(frame_rate)})
    return positive, uncond
