"""engine.moss —— MOSS-Image 的零件（第二套替换配方：128 通道 Flux2 latent）。

和 h3.py / wan.py 的分工一致：这里只放"这个模型族怎么拼"的纯函数，
Tone 只负责挑参数、调 run.sample / run.save_image。

对照来源（ComfyUI 原生实现，本文件不复制其代码，只按同样的数学在进程内重算）：
    comfy_extras/nodes_flux.py:38            EmptyFlux2LatentImage  128 通道空 latent
    comfy_extras/nodes_slg.py:91-161         SkipLayerGuidanceDiTSimple  单层跳层引导
    comfy/latent_formats.py                  Flux2  128 通道 / 16 空间压缩
    comfy/supported_models.py:2038           MOSSImage  shift 5.0 由 sampling_settings 自动生效
"""

from __future__ import annotations

import re

# clip 的 type 必须是 moss_image（虽然 VAE 用的是 flux2-vae，编码器是 qwen3.5-9b）
CLIP_TYPE = "MOSS_IMAGE"

LATENT_CHANNELS = 128
SPATIAL_DOWNSCALE = 16

# 官方 moss 模板只跳单层第 22 层，double_layers 留空
SLG_SINGLE_LAYERS = "22"
SLG_DOUBLE_LAYERS = ""


def empty_latent(rt, width: int, height: int, batch_size: int = 1):
    """文生图的空 latent：128 通道，空间压缩 16 倍。"""
    torch = rt.torch
    latent = torch.zeros(
        [batch_size, LATENT_CHANNELS, height // SPATIAL_DOWNSCALE, width // SPATIAL_DOWNSCALE],
        device=rt.mm.intermediate_device(),
    )
    return {"samples": latent}


def encode_prompt(clip, prompt: str):
    """MOSS 的 tokenizer 自己会补 llama 模板与 <think>，这里直接编。"""
    return clip.encode_from_tokens_scheduled(clip.tokenize(prompt))


def skip_layer_guidance(rt, model, *, double_layers: str = SLG_DOUBLE_LAYERS,
                        single_layers: str = SLG_SINGLE_LAYERS,
                        start_percent: float = 0.0, end_percent: float = 1.0):
    """等价 SkipLayerGuidanceDiTSimple：只改 uncond 那一路，跳过指定 DiT 层。

    moss 官方模板必带这一层（single_layers="22"）；去掉会让画面明显糊、结构散。
    """
    patcher = rt._mod("comfy.model_patcher")
    samplers = rt._mod("comfy.samplers")

    sampling = model.get_model_object("model_sampling")
    sigma_start = sampling.percent_to_sigma(start_percent)
    sigma_end = sampling.percent_to_sigma(end_percent)

    doubles = [int(i) for i in re.findall(r"\d+", double_layers or "")]
    singles = [int(i) for i in re.findall(r"\d+", single_layers or "")]
    if not doubles and not singles:
        return model

    def skip(args, extra_args):
        return args

    def calc_cond_batch_function(args):
        x = args["input"]
        inner = args["model"]
        conds = args["conds"]
        sigma = args["sigma"]
        model_options = args["model_options"]

        slg_options = model_options.copy()
        for layer in doubles:
            slg_options = patcher.set_model_options_patch_replace(
                slg_options, skip, "dit", "double_block", layer)
        for layer in singles:
            slg_options = patcher.set_model_options_patch_replace(
                slg_options, skip, "dit", "single_block", layer)

        cond, uncond = conds
        sigma_value = sigma[0].item()
        if sigma_value >= sigma_end and sigma_value <= sigma_start and uncond is not None:
            cond_out, _ = samplers.calc_cond_batch(inner, [cond, None], x, sigma, model_options)
            _, uncond_out = samplers.calc_cond_batch(inner, [None, uncond], x, sigma, slg_options)
            return [cond_out, uncond_out]
        return samplers.calc_cond_batch(inner, conds, x, sigma, model_options)

    patched = model.clone()
    patched.set_model_sampler_calc_cond_batch_function(calc_cond_batch_function)
    return patched
