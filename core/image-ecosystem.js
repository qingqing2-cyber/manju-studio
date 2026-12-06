// 生图生态（可勾选能力）清单：按模型架构列出这台机器「已装的增强能力」。
// 用户在「生图通道 → 刷新模型清单」右边的「生态」展开栏里多选，选中几个
// 才往 ComfyUI graph 挂对应节点 / 往提示词拼对应预设；一个都不选则完全不生效。
//
// 2026-11-11 新增：FLUX.1 Kontext dev 通道、Z-Image Fun ControlNet Union 2.1、
// Qwen-Image-Edit-2511 内置社区 LoRA（打光 / 新视角，做成提示词预设）。
//
// 判定「已装」= 对应权重文件能在挂载根目录里找到；builtin 的能力永远已装
// （能力已合进 GGUF 底座或属于通道自带，不需要额外下载）。

import fs from 'fs'
import path from 'path'
import { archOfFile } from './image-arch.js'
import { resolve as resolveLocal } from './local-paths.js'

// 权重可能落在哪些根目录下。
//
// 这里原来是四个写死的绝对路径（<本机权重目录>/ComfyUI 之类），那只是**本机**的挂载布局。
// 现在改成：设置里填的 ComfyUI 安装目录 + 各模型目录（checkpoints / diffusion_models
// / loras / vae）。扫不到就是「没装」，和以前一样，只是不再假装自己知道
// 别人把权重放在哪了。
function roots() {
  const out = []
  const home = resolveLocal('comfyui', 'home')
  if (home) out.push(path.join(home, 'models'))
  for (const key of ['checkpoints', 'diffusion_models', 'loras', 'vae']) {
    const p = resolveLocal('comfyui', key)
    if (p) out.push(p)
  }
  return out
}

export const FUN_CN_FILE = 'Z-Image-Turbo-Fun-Controlnet-Union-2.1-lite-2602-8steps.safetensors'
const FUN_CN_REL = 'model_patches/' + FUN_CN_FILE

// 每项：id / arch / label（中文，写清「具体是干什么的」）/ desc / kind / ...
//   kind: 'builtin'      通道自带能力，勾不勾都不额外挂节点（勾选仅表示启用参考图入口）
//         'graphNode'    选中才往 ComfyUI graph 挂节点 + 加载权重
//         'promptPreset' 选中才把 promptSuffix 追加到提示词（不下载任何权重）
export const ECOSYSTEMS = [
  {
    id: 'kontextEdit', arch: 'flux1kontext',
    label: '带图改图·保人物不变',
    desc: '传一张参考图，用英文指令改动作 / 换装 / 转视角，五官发型保持不变（Kontext 通道自带）',
    kind: 'builtin', builtin: true, needsRef: true,
  },
  {
    id: 'funControlnet', arch: ['zimageGguf', 'zimage'],
    label: '控制图锁构图与姿势',
    desc: '传一张线稿或姿势图，让出图沿它的构图与人物姿势走（Fun ControlNet Union 2.1）',
    kind: 'graphNode', files: [FUN_CN_REL], needsRef: true, strength: 1.0,
  },
  {
    id: 'qwenRealLight', arch: 'qwenEdit',
    label: '真实打光·照片级光效',
    desc: '往提示词追加自然光 / 逆光 / 边缘光描述，触发 2511 内置的打光能力（不下载权重）',
    kind: 'promptPreset', builtin: true,
    promptSuffix: '自然光照，柔和真实的现场光，边缘光，明暗层次分明，摄影级打光，避免平光',
  },
  {
    id: 'qwenNewView', arch: 'qwenEdit',
    label: '换机位·同一人新视角',
    desc: '往提示词追加换机位描述，触发 2511 内置的新视角能力，保持同一个人（不下载权重）',
    kind: 'promptPreset', builtin: true,
    promptSuffix: '更换拍摄机位，从另一个角度拍摄同一个人，保持人物五官、发型、服装完全一致',
  },
]

export function ecosystemsForArch(arch) {
  // 2026-11-11：arch 允许写成数组 —— 同一个生态可能对这一模型的多种权重格式
  // 都成立（如 Fun ControlNet 对 Z-Image 的 safetensors / gguf 都通用）。
  return ECOSYSTEMS.filter((e) => (Array.isArray(e.arch) ? e.arch.includes(arch) : e.arch === arch))
}

function diskHas(rel, roots) {
  return roots.some((r) => {
    try { return fs.existsSync(path.join(r, rel)) } catch { return false }
  })
}

// 给渲染层用：返回某模型「可选的生态」及每项是否已装。
export function listEcosystems(modelFile, opts = {}) {
  const rootList = opts.roots || roots()
  const arch = opts.arch || archOfFile(modelFile)
  return ecosystemsForArch(arch).map((e) => ({
    id: e.id,
    label: e.label,
    desc: e.desc,
    kind: e.kind,
    needsRef: !!e.needsRef,
    installed: e.builtin ? true : (e.files || []).every((f) => diskHas(f, rootList)),
  }))
}

// 提示词预设：把勾选的 promptPreset 追加到原提示词末尾。
export function applyPromptPresets(prompt, ecoIds = []) {
  const ids = Array.isArray(ecoIds) ? ecoIds : []
  const add = ECOSYSTEMS
    .filter((e) => e.kind === 'promptPreset' && ids.includes(e.id))
    .map((e) => e.promptSuffix)
  if (!add.length) return prompt
  return [String(prompt || '').trim(), ...add].filter(Boolean).join('，')
}

// 是否有「需要往 graph 挂控制图节点」的生态被勾选。
export function ecoNeedsControlImage(ecoIds = []) {
  const ids = Array.isArray(ecoIds) ? ecoIds : []
  return ids.includes('funControlnet')
}

export function ecoById(id) {
  return ECOSYSTEMS.find((e) => e.id === id) || null
}
