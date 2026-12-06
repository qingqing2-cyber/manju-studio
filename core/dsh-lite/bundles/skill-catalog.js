/**
 * 能力 · Skill 清单
 *
 * 为什么要有这一项：Skill 的加载器（core/agent/skills.js）早就写好了，
 * 但「我现在装了哪些 skill」这件事一直只有设置页的 Skill 页签能看到，
 * Agent 自己看不见 —— 它只能凭印象猜名字，猜错就白跑一轮。
 *
 * 这一项只读**本软件自己的**目录，绝不碰宿主 DSH 的那一池子：
 *   - 短剧：<项目根>/skills/  + <数据根>/plugins/skill/
 *   - 小说：<项目根>/skills-novel/ + <数据根>/plugins/skill-novel/
 * （skills.js 从 2026-12-02 起就不再扫 ~/.dsh/skills 了，这里只是照着用，
 *  不额外加任何外部目录 —— 加回来会让列表里九成都是别人家的东西。）
 *
 * 被人在设置页关掉的 skill 照旧列出来（enabled:false），
 * 因为「看不见了」和「被删了」在人眼里是一回事。
 */
import { registerBundle } from '../registry.js'
import { listSkills } from '../../agent/skills.js'
import { ok, bad, clip } from '../util.js'

/**
 * 取当前模式。
 *
 * **不能用 ctx.mode**：那是 toolMode，项目开了 maintain 时会变成 'maintain'，
 * 拿它去查 skill 目录会查空。ctx.projectMode 才是真实模式
 * （见 core/agent/index.js:862 的注释，以及 tools-maintain.js:59 的 skillMode）。
 */
function skillMode(ctx) {
  const m = String(ctx?.projectMode || '').toLowerCase()
  return m === 'novel' ? 'novel' : 'drama'
}

const MODE_LABEL = { drama: '短剧', novel: '小说' }

/** 按模式列一遍，给工具和详情页共用：两边看到的必须是同一份东西。 */
async function collect(ctx, a) {
  const asked = String(a?.mode ?? '').trim().toLowerCase()
  const mode = asked === 'novel' || asked === 'drama' ? asked : skillMode(ctx)
  const kw = String(a?.keyword ?? '').trim().toLowerCase()
  let all = []
  try {
    all = await listSkills(mode)
  } catch (e) {
    return { error: `读 skill 目录失败：${clip(e?.message || e, 160)}` }
  }
  const hit = kw
    ? all.filter((s) => `${s.name} ${s.dir} ${s.description}`.toLowerCase().includes(kw))
    : all
  return { mode, kw, hit }
}

registerBundle({
  id: 'skill-catalog',
  name: 'Skill 清单',
  group: '基础能力',
  note: '本软件装了哪些 skill，按当前模式列',
  version: '1.0.0',
  removable: true,
  defaultEnabled: true,
  // 详情页的「看当前清单」按钮走这里。只读：数一遍目录，不动任何文件。
  api: {
    detail: (ctx) => collect(ctx, {}),
  },
  rows: [
    {
      id: 'skill-list',
      kind: 'read',
      label: 'Skill 清单',
      callable: 'dsh_skill_list',
      panel: 'capability-list',
      module: null,
    },
  ],
  tools: [
    {
      name: 'dsh_skill_list',
      kind: 'read',
      label: '列出本模式的 skill',
      desc:
        '列出本软件里当前模式能用的 skill：名字、一句话说明、字数、开没开、归哪个模式。' +
        '不确定「有没有某个 skill」时先调它，别凭印象猜名字 —— 猜错会白跑一轮。' +
        '只列本软件自己的目录，不含宿主环境里的任何 skill。' +
        '传 mode 可以跨模式看一眼（"drama" / "novel"），不传就用当前项目模式。',
      params: {
        mode: '可选。"drama" 或 "novel"，不传就用当前项目模式',
        keyword: '可选。按名字/说明里的词筛，比如 "分镜"',
      },
      run: async (ctx, a) => {
        const got = await collect(ctx, a)
        if (got.error) return bad(got.error)
        const { mode, kw, hit } = got
        if (!hit.length) {
          return ok(
            `${MODE_LABEL[mode]}模式下一个 skill 都没有${kw ? `（关键词「${kw}」没筛到）` : ''}`,
            {
              mode,
              count: 0,
              keyword: kw || null,
              hint: kw
                ? '换个词试试，或者不传 keyword 看全部'
                : `往 ${mode === 'novel' ? 'skills-novel/' : 'skills/'} 里放一个带 SKILL.md 的目录就会出现在这里`,
            }
          )
        }
        const on = hit.filter((s) => s.enabled).length
        return ok(
          `${MODE_LABEL[mode]}模式 ${hit.length} 个 skill（${on} 个可用${hit.length - on ? `，${hit.length - on} 个在设置里被停用` : ''}）`,
          {
            mode,
            count: hit.length,
            keyword: kw || null,
            skills: hit.map((s) => ({
              name: s.name,
              dir: s.dir,
              description: clip(s.description, 200),
              chars: s.chars,
              enabled: s.enabled,
              scope: s.scope,
              // shared 现在恒为 false（不再有公共池），留着是为了老索引兼容
              shared: s.shared,
              home: s.home,
            })),
            hint: '要看正文用 read_skill(name)，这里的 description 只有一句话',
          }
        )
      },
    },
  ],
})
