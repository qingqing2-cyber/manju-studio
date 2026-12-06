/*! manjuNode:{"name":"counter","version":"1.0.0","displayName":"计数器节点","description":"示例画布节点：一个数进，加一出去。","author":"manju","configRules":[{"key":"step","type":"number","label":"每次加多少","default":1,"min":-1000,"max":1000}]} */

/**
 * counter —— 最小可用的画布节点插件示例。
 *
 * 插件市场里「画布节点」那一条：装完在「插件」页能看到它，点开能改步长。
 *
 * 校验要点（照 docs/插件开发指南.md §3 / §6）：
 *   - 文件名必须是 `<name>.umd.js`（counter.umd.js → name "counter"）
 *   - 第一行必须是 `/*! manjuNode:{...} *\/`
 *   - 源码里必须出现 `manjuNodes =` 或 `manjuNodes.` 之类的赋值/挂载，
 *     宿主靠这个正则确认它真的导出了节点表（不是随便一个 js 改个名）
 */

/** 节点表：key 是节点在画布上的类型名。 */
export const manjuNodes = {
  counter: {
    label: '计数器',
    /** 输入：一个数；输出：它加上步长。 */
    run(input, config = {}) {
      const step = Number(config.step ?? 1)
      const n = Number(input ?? 0)
      return Number.isFinite(n) ? n + step : step
    },
  },
}

export default manjuNodes
