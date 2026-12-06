/**
 * 白模预演台的打包入口。
 *
 * 页面（renderer/stage.html）的 CSP 是 script-src 'self'，不许内联、不许 CDN，
 * 所以 three 必须提前打成一个本地文件。esbuild 把 three + mp4-muxer + 这几个
 * 模块全打进 renderer/vendor/stage.bundle.js，页面只引那一个。
 *
 * 打包只发生在开发机（npm run build:stage）；用户拿到的是已经打好的 bundle，
 * 运行时依赖树仍然只有 electron + electron-builder。
 */
export * from './mannequin.js'
export * from './primitive.js'
export * from './validate.js'
export * from './motion.js'
export * from './scene.js'
export * from './sceneAnimation.js'
export * from './encode.js'
export * from './renderMedia.js'
