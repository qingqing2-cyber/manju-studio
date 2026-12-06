/*! manjuTool:{"name":"hello","version":"1.0.0","displayName":"Hello 工具","description":"示例工具插件：把一句话变成带问候的输出，可配问候语和大小写。","author":"manju","configRules":[{"key":"greeting","type":"text","label":"问候语","default":"你好","help":"拼在输出的最前面。"},{"key":"shout","type":"boolean","label":"全大写","default":false},{"key":"style","type":"select","label":"句式","default":"plain","options":[{"value":"plain","label":"直接说"},{"value":"sentence","label":"加一句「今天也要加油」"}]}]} */

/**
 * Hello —— 最小可用的工具插件示例。
 *
 * 插件市场里「装一个试试」的那一条：装完在「插件」页点开它，能改问候语、
 * 打开「全大写」、选句式；改完保存，配置落在 userdata/plugins/tool/hello.config.json。
 *
 * 注意两件事（照 docs/插件开发指南.md §6）：
 *   1. 第一行必须是 `/*! manjuTool:{...} *\/`，且 name 要跟文件名主干一致
 *      （hello.tool.js → hello），否则安装时静态校验直接拒。
 *   2. 必须有 `export default` —— 宿主靠这个正则确认它真的是个模块。
 *
 * 现在宿主还不 import() 插件产物（见指南 §0「尚未实现」），所以这个文件
 * 装上去之后的实际作用就是「证明安装链路通 + 配置表单能用」。等宿主开始
 * 加载了，run() 就是它被调用的入口。
 */

/** 工具主函数：宿主将来会带着 config 调它。 */
export function run(input, config = {}) {
  const greeting = String(config.greeting ?? '你好')
  const style = String(config.style ?? 'plain')
  const text = String(input ?? '')
  let out = `${greeting}，${text}`
  if (style === 'sentence') out += '。今天也要加油。'
  if (config.shout) out = out.toUpperCase()
  return out
}

export default {
  name: 'hello',
  version: '1.0.0',
  run,
}
