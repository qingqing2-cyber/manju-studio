"""engine.runtime —— 把本机 ComfyUI 的推理模块当作底层库绑定（零服务）。

ComfyUI 的 ``comfy/`` 是一个 namespace package（目录里没有 ``__init__.py``），
因此 ``import comfy.sd`` / ``comfy.samplers`` 只会加载推理代码，
不会拉起 ``main.py``、``server.py``、PromptServer、WebSocket 或任务队列。

这里只做三件事：

1. 在 import torch 之前把设备固定下来（CUDA_VISIBLE_DEVICES）；
2. 把 ComfyUI 根目录挂进 ``sys.path``，按需惰性 import 推理模块；
3. 提供加载 / 采样 / 解码 / 卸载的薄封装，供 Bank 里的 Tone 调用。

原始代码来源：https://github.com/Comfy-Org/ComfyUI （GPL-3.0）。
本文件不复制其实现，仅在进程内调用；修改记录见 engine/README.md。
"""

from __future__ import annotations

import contextlib
import gc
import importlib
import importlib.util
import logging
import os
import sys
from pathlib import Path


def _bind_path(root: str) -> str:
    root = str(Path(root).expanduser().resolve())
    if not Path(root, "comfy").is_dir():
        raise FileNotFoundError(
            "comfyui_root 指向的目录里没有 comfy/ 包：{}\n"
            "请在 models/config.json 里填写真实的 ComfyUI 根目录。".format(root)
        )
    if root not in sys.path:
        sys.path.insert(0, root)
    return root


def _pin_device(device: str) -> None:
    """必须在 import torch 之前调用：用 CUDA_VISIBLE_DEVICES 把目标卡设为 cuda:0。"""
    if not device or device == "cpu":
        return
    if not device.startswith("cuda:"):
        raise ValueError("device 只支持 cuda:N 或 cpu，收到：{!r}".format(device))
    index = device.split(":", 1)[1].strip()
    if not index.isdigit():
        raise ValueError("device 格式应为 cuda:0 / cuda:1，收到：{!r}".format(device))
    mask = os.getenv("CUDA_VISIBLE_DEVICES")
    if mask is None:
        os.environ["CUDA_VISIBLE_DEVICES"] = index
    elif "," in mask:
        tokens = [item.strip() for item in mask.split(",")]
        ordinal = int(index)
        if ordinal >= len(tokens) or not tokens[ordinal]:
            raise ValueError(f"{device} 不在 CUDA_VISIBLE_DEVICES 允许的范围内")
        torch = sys.modules.get("torch")
        if torch is not None and torch.cuda.is_initialized():
            if torch.cuda.current_device() != ordinal:
                raise ValueError(f"CUDA 进程已使用其他设备。请在独立进程使用 {device}。")
        else:
            os.environ["CUDA_VISIBLE_DEVICES"] = tokens[ordinal]


class Runtime:
    """ComfyUI 推理模块的惰性句柄。"""

    _GGUF_PACK = None  # ComfyUI-GGUF 的 loader/ops 模块（进程内共享）

    def __init__(
        self, comfyui_root: str, device: str = "cuda:0", *,
        dynamic_vram: bool = True, vram_headroom_gb: float = 0.1,
        sage_attention: bool = False, fp16_accumulation: bool = False,
        disable_pinned_memory: bool = False, disable_comfy_compiler: bool = False,
    ):
        _pin_device(device)
        self.root = _bind_path(comfyui_root)
        self.device = device
        self._mods: dict[str, object] = {}
        self._tracker = None
        self.dynamic_vram = self._init_backend(
            dynamic_vram, vram_headroom_gb, sage_attention, fp16_accumulation,
            disable_pinned_memory, disable_comfy_compiler,
        )

    def _init_backend(self, dynamic_vram, headroom_gb, sage_attention, fp16_accumulation,
                      disable_pinned_memory, disable_comfy_compiler):
        # ComfyUI owns one memory manager for the entire process.
        if "comfy.model_management" in sys.modules:
            return getattr(sys.modules.get("comfy.memory_management"), "aimdo_enabled", False)

        cli = self._mod("comfy.cli_args")
        cli.args.cpu = self.device == "cpu"
        if self.device == "cpu":
            return False

        if disable_pinned_memory:
            cli.args.disable_pinned_memory = True
        if disable_comfy_compiler:
            cli.args.disable_comfy_compiler = True
            cli.args.disable_cuda_graphs = True
        if sage_attention and importlib.util.find_spec("sageattention") is not None:
            cli.args.use_sage_attention = True
        if fp16_accumulation:
            cli.args.fast.add(cli.PerformanceFeature.Fp16Accumulation)
        if os.name == "nt":
            os.environ.setdefault("MIMALLOC_PURGE_DELAY", "0")
        if "torch" not in sys.modules and not (
            os.environ.get("PYTORCH_CUDA_ALLOC_CONF") or os.environ.get("PYTORCH_ALLOC_CONF")
        ):
            try:
                self._mod("cuda_malloc")
            except ModuleNotFoundError as exc:
                if exc.name != "cuda_malloc":
                    raise

        if not dynamic_vram or not getattr(cli, "enables_dynamic_vram", lambda: False)():
            return False
        try:
            # AIMDO's buffers capture the native library at import time.
            control = self._mod("comfy_aimdo.control")
            try:
                loaded = control.init(nvml_pressure=True)
            except TypeError:
                loaded = control.init()
            if not loaded:
                return False
            mm = self.mm
            if not mm.is_nvidia() or mm.torch_version_numeric < (2, 8):
                return False
            patcher = self._mod("comfy.model_patcher")
            memory = self._mod("comfy.memory_management")
            prefetch = self._mod("comfy.model_prefetch")
            vbar = self._mod("comfy_aimdo.model_vbar")
            if not (
                hasattr(patcher, "PromptModelTracker")
                and hasattr(prefetch, "cleanup_prefetch_queues")
                and hasattr(mm, "reset_cast_buffers")
                and hasattr(vbar, "vbars_reset_watermark_limits")
                and hasattr(control, "set_log_info")
            ):
                return False
            indices = [device.index for device in mm.get_all_torch_devices()]
            headroom = int(float(headroom_gb) * 1024 ** 3)
            try:
                ready = control.init_devices((index, headroom) for index in indices)
            except TypeError:
                ready = control.init_devices(indices)
            if not ready:
                return False
            # Match ComfyUI's native logging threshold before running a model.
            control.set_log_info()
            patcher.CoreModelPatcher = patcher.ModelPatcherDynamic
            memory.aimdo_enabled = True
            return True
        except (ImportError, AttributeError, OSError) as exc:
            logging.getLogger(__name__).info("Dynamic VRAM unavailable: %s", exc)
            return False

    @contextlib.contextmanager
    def generation(self):
        if self.dynamic_vram:
            self._tracker = self._mod("comfy.model_patcher").PromptModelTracker()
        try:
            with self.torch.inference_mode():
                yield
        finally:
            if self._tracker is not None:
                self._tracker.end()
                self._tracker = None

    def track(self, model):
        if self._tracker is not None:
            self._tracker.add(model)

    @contextlib.contextmanager
    def stage(self):
        """Release temporary buffers at the same boundaries as ComfyUI's nodes."""
        try:
            yield
        except BaseException:
            try:
                self._cleanup_stage()
            except Exception:
                logging.getLogger(__name__).warning("Error releasing stage buffers", exc_info=True)
            raise
        else:
            self._cleanup_stage()

    def _cleanup_stage(self):
        if self.dynamic_vram:
            self._mod("comfy.model_prefetch").cleanup_prefetch_queues()
            self.mm.reset_cast_buffers()
            self._mod("comfy_aimdo.model_vbar").vbars_reset_watermark_limits()

    def is_oom(self, exc):
        check = getattr(self._mods.get("comfy.model_management"), "is_oom", None)
        return bool(check and check(exc))

    # ---------------------------------------------------------------- imports
    def _mod(self, name: str):
        mod = self._mods.get(name)
        if mod is None:
            mod = importlib.import_module(name)
            self._mods[name] = mod
        return mod

    def video_acceleration(self):
        attention = getattr(self._mod("comfy.ldm.modules.attention"), "optimized_attention", None)
        matmul = getattr(self.torch.backends.cuda, "matmul", None)
        return {
            "dynamic_vram": self.dynamic_vram,
            "attention_default": getattr(attention, "__name__", None),
            "fp16_accumulation": bool(getattr(matmul, "allow_fp16_accumulation", False)),
        }

    def versions(self):
        try:
            comfy = self._mod("comfyui_version").__version__
        except (ImportError, AttributeError):
            comfy = None
        torch = self.torch
        return {"comfyui": comfy, "torch": str(torch.__version__), "cuda": torch.version.cuda,
                "device": self.device, "cuda_visible_devices": os.getenv("CUDA_VISIBLE_DEVICES"),
                "dynamic_vram": self.dynamic_vram}

    @property
    def torch(self):
        return self._mod("torch")

    @property
    def sd(self):
        return self._mod("comfy.sd")

    @property
    def samplers(self):
        return self._mod("comfy.samplers")

    @property
    def mm(self):
        return self._mod("comfy.model_management")

    @property
    def utils(self):
        return self._mod("comfy.utils")

    @property
    def nested(self):
        return self._mod("comfy.nested_tensor")

    @property
    def sample(self):
        return self._mod("comfy.sample")

    # ------------------------------------------------------------- load / free
    def gguf_pack(self):
        """惰性挂载 ComfyUI-GGUF 的 loader/ops（目录名含连字符，不可直接 import）。

        以包名 ``ggufpack`` + ``submodule_search_locations`` 指向
        ``<root>/custom_nodes/ComfyUI-GGUF`` 执行其 ``loader.py``；不触碰
        ``__init__.py``（顶部 ``import nodes`` 会拉起整个 ComfyUI 节点体系）。

        这样挂出来的 ``ggufpack`` 就是 loader 模块本身，因此补两个属性让它
        看起来像那个包：``.loader`` 指自己、``.ops`` 指已加载的 ggufpack.ops。
        """
        pack = Runtime._GGUF_PACK
        if pack is None:
            root = Path(self.root, "custom_nodes", "ComfyUI-GGUF")
            if not Path(root, "loader.py").is_file():
                raise FileNotFoundError(
                    "找不到 ComfyUI-GGUF 包：{}".format(root)
                )
            spec = importlib.util.spec_from_file_location(
                "ggufpack",
                str(Path(root, "loader.py")),
                submodule_search_locations=[str(root)],
            )
            pack = importlib.util.module_from_spec(spec)
            sys.modules["ggufpack"] = pack
            spec.loader.exec_module(pack)
            pack.ops = sys.modules.get("ggufpack.ops") or importlib.import_module("ggufpack.ops")
            pack.loader = pack
            Runtime._GGUF_PACK = pack
        return pack

    def load_unet(self, path: str, *, dequant_dtype=None, patch_dtype=None):
        """加载扩散模型。.gguf 走 ComfyUI-GGUF 路径，其余走原生 safetensors。"""
        if str(path).lower().endswith(".gguf"):
            return self.load_unet_gguf(
                path, dequant_dtype=dequant_dtype, patch_dtype=patch_dtype
            )
        return self.sd.load_diffusion_model(path, model_options={})

    def load_unet_gguf(self, path: str, *, dequant_dtype=None, patch_dtype=None):
        """与 ComfyUI-GGUF 节点 UnetLoaderGGUF 等价的进程内实现（不打 LoRA，
        因此普通 ModelPatcher 即可，无需 GGUFModelPatcher）。"""
        pack = self.gguf_pack()
        ops = pack.ops.GGMLOps()
        if dequant_dtype is not None:
            ops.Linear.dequant_dtype = dequant_dtype
        if patch_dtype is not None:
            ops.Linear.patch_dtype = patch_dtype
        sd, extra = pack.loader.gguf_sd_loader(path, handle_prefix="model.diffusion_model.")
        return self.sd.load_diffusion_model_state_dict(
            sd, model_options={"custom_operations": ops}, metadata=extra.get("metadata", {})
        )

    def load_clip(self, path, *, clip_type=None):
        """加载文本编码器。``path`` 可为单文件或文件列表（DualCLIP 场景）。

        ``clip_type`` 缺省沿用历史上的 MINIMAX（H3 系列 Qwen3-VL-32B）；
        Tone 可传字符串（如 "WAN" / "LTXV" / "MOSS_IMAGE"）或枚举。列表里
        任一文件是 .gguf 时走 ComfyUI-GGUF 的 gguf_clip_loader 路径。
        """
        paths = [path] if isinstance(path, str) else list(path)
        if not paths:
            raise ValueError("load_clip 至少要一个文本编码器文件")
        if clip_type is None:
            ctype = self.sd.CLIPType.MINIMAX
        elif isinstance(clip_type, str):
            ctype = getattr(self.sd.CLIPType, clip_type.upper())
        else:
            ctype = clip_type
        if any(str(p).lower().endswith(".gguf") for p in paths):
            return self.load_clip_gguf(paths, ctype)
        return self.sd.load_clip(paths, embedding_directory=None, clip_type=ctype)

    def load_clip_gguf(self, paths, clip_type):
        """与 ComfyUI-GGUF 节点 CLIPLoaderGGUF/DualCLIPLoaderGGUF 等价。

        LTX-2.3 的文本编码器是两个文件的组合（gemma3 的 .gguf +
        embeddings_connectors 的 .safetensors），所以这里必须逐个文件按扩展名
        分流：.gguf 走 gguf_clip_loader，其余走 load_torch_file。整批都当 gguf
        处理会在第二个文件上直接炸。
        """
        pack = self.gguf_pack()
        ops = pack.ops.GGMLOps()
        state_dicts = []
        for p in paths:
            if str(p).lower().endswith(".gguf"):
                state_dicts.append(pack.loader.gguf_clip_loader(str(p)))
            else:
                state_dicts.append(self.utils.load_torch_file(str(p), safe_load=True))
        return self.sd.load_text_encoder_state_dicts(
            state_dicts=state_dicts,
            embedding_directory=None,
            clip_type=clip_type,
            model_options={
                "custom_operations": ops,
                "initial_device": self.mm.text_encoder_offload_device(),
            },
        )

    def load_vae(self, path: str):
        """加载 VAE。

        坑：dynamic patcher 用 ``load_state_dict(assign=True)`` 装载权重，会在
        ``VAE.__init__`` 把模型转成 ``vae_dtype``（通常是 fp16）之后，又把权重换回
        文件里的原始 dtype（fp32）。结果是 conv 的 bias 是 fp32、输入是 fp16，
        decode 直接报 ``Input type (Half) and bias type (float) should be the same``。

        修法：权重全是 fp32 的 VAE 就让 ``vae_dtype`` 也取 fp32——让运算 dtype
        跟权重 dtype 一致，assign 之后不会再出现类型错配。
        """
        sd, metadata = self.utils.load_torch_file(path, safe_load=True, return_metadata=True)
        torch = self.torch
        floats = {value.dtype for value in sd.values()
                  if hasattr(value, "dtype") and value.is_floating_point()}
        dtype = torch.float32 if floats == {torch.float32} else None
        return self.sd.VAE(sd=sd, metadata=metadata, dtype=dtype)

    def load_lora(self, path: str):
        return self.utils.load_torch_file(path, safe_load=True, return_metadata=True)

    def apply_model_lora(self, model, lora, strength):
        """返回带 LoRA 补丁的 patcher，底层权重由 ComfyUI 共享。"""
        weights, metadata = lora
        patched, _ = self.sd.load_lora_for_models(
            model, None, weights, strength, 0.0, lora_metadata=metadata,
        )
        return patched

    # ----------------------------------------------------------------- sampling
    def sample_latent(
        self,
        model,
        positive,
        negative,
        latent,
        noise,
        cfg: float,
        steps: int,
        sampler_name: str,
        scheduler: str,
        seed: int,
        sigmas=None,
        noise_mask=None,
    ):
        if sigmas is not None:
            guider = self.samplers.CFGGuider(model)
            if negative is None:
                guider.inner_set_conds({"positive": positive})
            else:
                guider.set_conds(positive, negative)
                guider.set_cfg(cfg)
            kwargs = {"disable_pbar": True, "seed": seed}
            if noise_mask is not None:
                kwargs["denoise_mask"] = noise_mask
            try:
                out = guider.sample(
                    noise, latent, self.samplers.sampler_object(sampler_name),
                    self.torch.tensor(sigmas, dtype=self.torch.float32),
                    **kwargs,
                )
            except TypeError:
                # 老版本 guider 没有 denoise_mask 参数
                kwargs.pop("denoise_mask", None)
                out = guider.sample(
                    noise, latent, self.samplers.sampler_object(sampler_name),
                    self.torch.tensor(sigmas, dtype=self.torch.float32),
                    **kwargs,
                )
            return out.to(device=self.mm.intermediate_device(), dtype=self.mm.intermediate_dtype())

        return self.sample.sample(
            model,
            steps=steps,
            noise=noise,
            cfg=cfg,
            sampler_name=sampler_name,
            scheduler=scheduler,
            positive=positive,
            negative=negative,
            latent_image=latent,
            seed=seed,
            noise_mask=noise_mask,
            disable_pbar=True,
        )

    def prepare_noise(self, latent, seed: int):
        return self.sample.prepare_noise(latent, seed)

    # ------------------------------------------------------------------ decode
    def decode(self, vae, latent):
        """latent 可能是 AV NestedTensor（视频+音频），这里只取第一路视频。"""
        if getattr(latent, "is_nested", False):
            latent = latent.unbind()[0]
        return vae.decode(latent)

    def decode_tiled(self, vae, latent, *, tile=256, overlap=64, tile_t=None, temporal=False):
        """分块解码：整帧解码在 8GB 卡上会超显存（Wan VAE 实测峰值 8.84 GiB）。

        统一走 ``vae.decode_tiled()``（comfy/sd.py:1455）：它会先按分块尺寸
        ``load_models_gpu`` 把 VAE 权重搬上卡，再分派到 2D/3D 分块实现，最后把
        通道维搬到最后（``[B, T, H, W, C]``）。

        **不要直接调 ``decode_tiled_3d``**：那条路只把输入搬到 device、不搬权重，
        VAE 第一次使用（权重还在 CPU）时会报
        ``Input type (torch.cuda.FloatTensor) and weight type (torch.FloatTensor)
        should be the same`` —— t21 的 MOSS 出图就是这么挂的（它全程不 encode，
        VAE 权重一直没被 load 上卡）。
        """
        if getattr(latent, "is_nested", False):
            latent = latent.unbind()[0]
        if hasattr(vae, "decode_tiled"):
            kwargs = {"tile_x": tile, "tile_y": tile, "overlap": overlap}
            if tile_t:
                kwargs["tile_t"] = tile_t
            return vae.decode_tiled(latent, **kwargs)
        if temporal and hasattr(vae, "decode_tiled_3d"):
            out = vae.decode_tiled_3d(latent, tile_t=tile_t or 999, tile_x=tile, tile_y=tile,
                                      overlap=(1, overlap, overlap))
            return out.movedim(1, -1) if out.dim() == 5 else out
        if hasattr(vae, "decode_tiled_"):
            return vae.decode_tiled_(latent, tile_x=tile, tile_y=tile, overlap=overlap)
        return self.decode(vae, latent)

    def decode_audio(self, vae, latent):
        """与 comfy_extras.nodes_audio.vae_decode_audio 等价（含音量归一化）。"""
        torch = self.torch
        if getattr(latent, "is_nested", False):
            latent = latent.unbind()[-1]
        audio = vae.decode(latent).movedim(-1, 1)
        std = torch.std(audio, dim=[1, 2], keepdim=True) * 5.0
        std[std < 1.0] = 1.0
        audio = audio / std
        rate = getattr(vae, "audio_sample_rate_output", getattr(vae, "audio_sample_rate", 32000))
        return {"waveform": audio, "sample_rate": int(rate)}

    # ------------------------------------------------------------------ unload
    def offload_all(self) -> None:
        """把已加载模型赶出显存，但保留 Python 对象（权重留在内存/磁盘映射里）。"""
        mm = self._mods.get("comfy.model_management")
        if mm is None:
            return
        for name in ("unload_all_models", "soft_empty_cache"):
            fn = getattr(mm, name, None)
            if fn is None:
                continue
            try:
                fn()
            except Exception:
                pass
        torch = self._mods.get("torch")
        if torch is not None:
            try:
                torch.cuda.empty_cache()
            except Exception:
                pass

    def set_reserve_vram(self, gigabyte: float) -> None:
        """给激活值/解码留出的显存余量（ComfyUI 的 EXTRA_RESERVED_VRAM）。

        16GB 卡跑 20GB int8 底盘时这一步很关键：留得够，权重就少驻留、按块流式；
        留得少，前向能跑但 VAE 解码一定会撞 OOM。
        """
        mm = self.mm
        if gigabyte is not None:
            mm.EXTRA_RESERVED_VRAM = int(float(gigabyte) * 1024 ** 3)

    def hard_reset(self) -> None:
        """彻底清场：同步 → 卸载 → 回收 → 清空显存缓存。

        16 GB 卡上 20 GB 底盘 + 15 GB 文本编码器不可能同时驻留，
        视频换一次生成就得从零开始，否则残余碎片会让下一次直接在加载阶段 OOM。
        """
        torch = self._mods.get("torch")
        if torch is not None:
            try:
                torch.cuda.synchronize()
            except Exception:
                pass
        self.offload_all()
        gc.collect()
        if torch is not None:
            try:
                torch.cuda.synchronize()
                torch.cuda.empty_cache()
                torch.cuda.ipc_collect()
            except Exception:
                pass

    def unload(self) -> None:
        """退出时释放模型与显存；失败也不该影响调用方。"""
        mm = self._mods.get("comfy.model_management")
        if mm is not None:
            for name in ("unload_all_models", "soft_empty_cache"):
                fn = getattr(mm, name, None)
                if fn is None:
                    continue
                try:
                    fn()
                except Exception:
                    pass
        torch = self._mods.get("torch")
        gc.collect()
        if torch is not None:
            try:
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                    torch.cuda.ipc_collect()
            except Exception:
                pass
        self._mods.clear()
