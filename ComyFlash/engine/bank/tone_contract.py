"""engine.bank.tone_contract —— 非 H3 底盘 Tone 的声明骨架。

h3_contract.h3_tone 把 H3 的画布/帧网格/采样策略全写死了（17k+5 帧、768 短边、
Pika sigma、SKILL.md 提示词指南）。换底盘的 Tone（MOSS 出图、Wan2.2 视频、
LTX 音视频）走这里：只补 contracts.request_schema 需要的通用键，
画布、帧网格、采样策略、硬件门槛都由 Tone 自己声明。

通用键（contracts.py 只认这些）：
    inputs.required / inputs.fields      必需输入与字段声明
    controls.prompt/resolution/seed      标准控制
    controls.duration                   仅视频
    advanced                            每个键必须有 default
    temporal                            仅视频：fps/frame_step/frame_offset/min_frames
    outputs                             media_type / formats / audio_required
"""

from __future__ import annotations

from .. import media

_DECL_TYPES = {"steps": "integer", "cfg": "number", "lora_strength": "number",
               "shift": "number", "multiplier": "number",
               "max_shift": "number", "base_shift": "number",
               "i2v_strength": "number", "denoise": "number",
               "tile": "integer", "overlap": "integer",
               "strength": "number", "scale": "number"}


def tone(spec, *, capability, sizes, grid=32, max_pixels=None, min_explicit_edge=None,
         empty_alias=None, image_role=None, image_items=(1, 1), image_note=None,
         temporal=None, presets=None, sampling_policy=None, hardware=None,
         latency_class=None, formats=None, audio_required=False, tags=(),
         prompt_guide=None):
    """补齐 Tone 声明。``sizes`` 是 名字 -> [宽, 高] 的字典（或 list 的 list）。

    所有尺寸都必须是 ``grid`` 的倍数、短边不小于 ``min_explicit_edge``、
    面积不超过 ``max_pixels``——resolve_canvas 会照着这三条校验显式 WxH。
    """
    video = spec["output"] == "video"
    controls = spec["controls"]

    fields = {"prompt": {"type": "string", "role": "prompt", "media_type": "text", "required": True}}
    controls.setdefault("prompt", {})
    controls["prompt"].update(type="string", pattern=r"\S")
    if image_role:
        image = controls.setdefault("image_in", {})
        image["min_items"], image["max_items"] = image_items
        image["type"] = "path_artifact_or_list"
        if image_note:
            image.setdefault("note", image_note)
        fields["image_in"] = {
            "type": "path_artifact_or_list", "role": image_role, "media_type": "image",
            "required": True, "min_items": image_items[0], "max_items": image_items[1],
        }
        spec["inputs"].setdefault("required", ["prompt"])
        if "image_in" not in spec["inputs"]["required"]:
            spec["inputs"]["required"].append("image_in")
    spec["inputs"]["fields"] = fields

    controls.setdefault("seed", {})["type"] = "integer"

    canvas = controls.setdefault("resolution", {})
    canvas.update(type="string", grid=int(grid),
                  sizes={name: list(size) for name, size in dict(sizes).items()})
    if max_pixels:
        canvas["max_pixels"] = int(max_pixels)
    if min_explicit_edge:
        canvas["min_explicit_edge"] = int(min_explicit_edge)
    if empty_alias:
        canvas["empty_alias"] = empty_alias
    canvas.setdefault("default", empty_alias or next(iter(canvas["sizes"])))

    for key, decl in (spec.get("advanced") or {}).items():
        decl["type"] = _DECL_TYPES.get(key, "string")
        if "min" in decl or "max" in decl:
            decl.setdefault("coerce_numeric", True)

    spec.setdefault("schema_version", "0.2")
    spec.setdefault("version", "0.2")
    spec["tags"] = list(tags) or [spec["output"], capability]
    spec["capabilities"] = [capability] + (["joint_audio"] if audio_required else [])
    spec["outputs"] = {
        "media_type": spec["output"],
        "formats": sorted(formats or (media.VIDEO_EXT if video else media.IMAGE_EXT)),
        "audio_required": bool(audio_required),
    }
    spec["hardware_requirements"] = hardware or {"device": "cuda"}
    spec["latency_class"] = latency_class or (
        "tens_of_seconds_to_minutes" if video else "seconds_to_tens_of_seconds")
    if prompt_guide:
        spec["prompt_guide_ref"] = prompt_guide

    if video:
        controls.setdefault("duration", {"default": 2.0, "min": 0.5, "max": 5.0})
        controls["duration"].update(type="number", coerce_numeric=True)
        if temporal:
            spec["temporal"] = dict(temporal)
            spec["temporal"].setdefault("duration_policy", "round_then_ceil_to_grid")
    if presets:
        spec["presets"] = presets
    if sampling_policy:
        spec["sampling_policy"] = sampling_policy
    return spec
