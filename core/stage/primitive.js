/**
 * 九种基础几何体：替掉 Toonflow 用的 threejson 包。
 *
 * Toonflow 那套靠 threejson 把一份 JSON 描述变成 three 对象；我们只需要它的
 * 九种 objType，没必要为一个 alpha 版依赖背包袱，所以这里手写。
 * 参数名与 three 的几何体构造参数一致（segments 之类），调用方不用改。
 */
import {
  BoxGeometry, CapsuleGeometry, ConeGeometry, CylinderGeometry,
  Mesh, PlaneGeometry, RingGeometry, SphereGeometry, TorusGeometry,
} from 'three'

export const PRIMITIVE_TYPES = ['box', 'sphere', 'cylinder', 'cone', 'ring', 'torus', 'capsule', 'plane']

/** 取一个整数参数并夹到安全范围；segments 类参数必须 1~64。 */
function seg(value, fallback, min = 1, max = 64) {
  const n = Math.round(Number(value))
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

function pos(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

/**
 * 按 objType + geometry 参数造几何体。
 * @param {string} objType 九种之一（mannequin 不走这里）
 * @param {object} geometry 参数对象，键名同 three 构造参数
 */
export function createPrimitiveGeometry(objType, geometry = {}) {
  const g = geometry && typeof geometry === 'object' ? geometry : {}
  switch (objType) {
    case 'box':
      return new BoxGeometry(
        pos(g.width, 1), pos(g.height, 1), pos(g.depth, 1),
        seg(g.widthSegments, 1), seg(g.heightSegments, 1), seg(g.depthSegments, 1),
      )
    case 'sphere':
      return new SphereGeometry(
        pos(g.radius, 0.5), seg(g.widthSegments, 16, 3), seg(g.heightSegments, 12, 2),
        pos(g.phiStart, 0), pos(g.phiLength, Math.PI * 2),
        pos(g.thetaStart, 0), pos(g.thetaLength, Math.PI),
      )
    case 'cylinder':
      return new CylinderGeometry(
        pos(g.radiusTop, 0.5), pos(g.radiusBottom, 0.5), pos(g.height, 1),
        seg(g.radialSegments, 16, 3), seg(g.heightSegments, 1),
        g.openEnded === true, pos(g.thetaStart, 0), pos(g.thetaLength, Math.PI * 2),
      )
    case 'cone':
      return new ConeGeometry(
        pos(g.radius, 0.5), pos(g.height, 1),
        seg(g.radialSegments, 16, 3), seg(g.heightSegments, 1),
        g.openEnded === true, pos(g.thetaStart, 0), pos(g.thetaLength, Math.PI * 2),
      )
    case 'ring':
      return new RingGeometry(
        pos(g.innerRadius, 0.25), pos(g.outerRadius, 0.5),
        seg(g.thetaSegments, 16, 3), seg(g.phiSegments, 1),
        pos(g.thetaStart, 0), pos(g.thetaLength, Math.PI * 2),
      )
    case 'torus':
      return new TorusGeometry(
        pos(g.radius, 0.5), pos(g.tube, 0.2),
        seg(g.radialSegments, 8, 3), seg(g.tubularSegments, 24, 3), pos(g.arc, Math.PI * 2),
      )
    case 'capsule':
      return new CapsuleGeometry(
        pos(g.radius, 0.35), pos(g.length, 0.8),
        seg(g.capSegments, 8, 2), seg(g.radialSegments, 16, 3),
      )
    case 'plane':
      return new PlaneGeometry(
        pos(g.width, 1), pos(g.height, 1), seg(g.widthSegments, 1), seg(g.heightSegments, 1),
      )
    default:
      return null
  }
}

/** 造一个可直接加进场景的 Mesh（几何体认不出时返回 null）。 */
export function createPrimitiveMesh(objType, geometry, material) {
  const geo = createPrimitiveGeometry(objType, geometry)
  if (!geo) return null
  const mesh = new Mesh(geo, material)
  mesh.castShadow = true
  mesh.receiveShadow = true
  return mesh
}
