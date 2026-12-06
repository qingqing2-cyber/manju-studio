/**
 * 人偶的 16 个关节名。
 *
 * 单独一个文件是为了让校验层不依赖 three：Node 里跑测试时 three 装不了/太慢，
 * 但关节名这份清单是纯数据，谁都能用。
 */
export const MANNEQUIN_JOINTS = [
  'hips', 'spine', 'neck', 'head',
  'leftShoulder', 'leftElbow', 'leftWrist', 'rightShoulder', 'rightElbow', 'rightWrist',
  'leftHip', 'leftKnee', 'leftAnkle', 'rightHip', 'rightKnee', 'rightAnkle',
]
