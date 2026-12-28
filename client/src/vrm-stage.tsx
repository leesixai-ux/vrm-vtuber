import { useCallback, useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { VRMLoaderPlugin, VRMUtils, type VRM } from "@pixiv/three-vrm";

export type StageBackground = "hotel" | "stage" | "scene";
export type Emotion = "happy" | "angry" | "sad" | "relaxed" | "surprised" | "neutral";
export type Motion = "wave" | "nod" | "bow";
export type Pose = "idle" | "hero" | "salute" | "kneeling" | "prayer" | "standing";

// 持續活動循環：跳舞／搖擺／轉圈／拍手／原地踏步／健身，
// 程序編舞跟 BPM 一直 loop，跨回合、靜默都唔停，講嘢照郁；
// null＝冇活動（幅度平滑收返零）。每 4 拍換花式、每 16 拍
// 有轉身 accent，唔會機械式同一 loop。
export type ActivityMode = "dance" | "sway" | "spin" | "clap" | "march" | "workout";
export interface ActivitySignal {
  mode: ActivityMode;
  bpm: number;
  intensity: number;
  label: string;
}

export interface MotionSignal {
  motion: Motion;
  nonce: number;
}

// 互動棒：界王喺畫面拖一枝 3D 棒同角色互動。舞台每幀計棒尖
// 同身體距離／速度，角色即時望住、擰頭擰身跟、伸手去掂；
// 入到「近／掂到／篤到／揮得快」狀態就發事件俾 App 出對白
// 同聲（舞台同 App 兩邊都有節流，唔會洗版）。
export type PropReactionKind = "near" | "touch" | "poke" | "fast";
export interface PropEvent {
  kind: PropReactionKind;
  // 棒尖喺角色邊一邊（character 左右，+X 係佢左手邊）。
  side: "left" | "right" | "center";
  speed: number;
  distance: number;
}

// 持續動作系統四層：(1) 姿勢 list 嘅 base pose；(2) held pose
// ——個腦每句俾嘅關節角度（度，server 已夾安全範圍）變成新嘅
// 保持姿勢，疊喺 base 上面平滑過渡並一直保持到下一句，期間
// 有微動作（呼吸、重心轉移、頭部微動、眨眼、SpringBone）唔會
// 定死；(3) transient gesture（揮手／點頭／鞠躬＋講嘢強調
// 拍子）疊喺 held 上面，做完返 held；(4) 情緒＋intensity 驅動
// 微動作幅度／速度同拍子頻率。jointPose null＝淨係 base。
export interface JointPose {
  label: string;
  headPitch: number;
  headYaw: number;
  headRoll: number;
  spinePitch: number;
  spineYaw: number;
  spineRoll: number;
  chestPitch: number;
  chestYaw: number;
  hipsHeight: number;
  hipsSway: number;
  leftArmOut: number;
  rightArmOut: number;
  leftArmForward: number;
  rightArmForward: number;
  leftForearmBend: number;
  rightForearmBend: number;
  leftForearmIn: number;
  rightForearmIn: number;
  leftWrist: number;
  rightWrist: number;
}

interface StageProps {
  chunkUrls: string[] | null;
  emotion: Emotion;
  pose: Pose;
  motionSignal: MotionSignal | null;
  jointPose: JointPose | null;
  activity: ActivitySignal | null;
  // 0–1，個腦跟情緒俾；驅動微動作幅度／速度、過渡速度、拍子頻率。
  intensity: number;
  continuous: boolean;
  speaking: boolean;
  // 自主生命層狀態：等個腦／語音嗰陣做思考動作，界王打字
  // 嗰陣望住佢傾身；兩者都唔會令角色停低等。
  thinking: boolean;
  typing: boolean;
  onLifeLabel?: (label: string) => void;
  lookMode: "pointer" | "camera";
  framing: "upper" | "full";
  // 背景：hotel＝3D 酒店房（暖光燈具）；stage＝原本舞台；
  // scene＝情景圖全幅嗰陣嘅透明舞台（淨係柔和腳影）。
  background: StageBackground;
  // 情景圖全幅顯示嗰陣舞台縮細做左下角小窗：鏡頭掣改兩列
  // 格仔、收起拖動提示，唔好俾小窗剪走或者疊住標籤。
  compact?: boolean;
  // 互動棒：開關、拖動模式（棒／鏡頭，唔打架）、深淺 0–1
  // （App slider 同雙指推拉共用同一個值）。
  propOn: boolean;
  propDragMode: "prop" | "camera";
  propDepth: number;
  onPropDepthChange?: (depth: number) => void;
  onPropEvent?: (event: PropEvent) => void;
  onLoaded: () => void;
}

const EMOTIONS: Emotion[] = ["happy", "angry", "sad", "relaxed", "surprised", "neutral"];
// VRM 0.x models may register expressions under legacy or custom names
// (three-vrm maps joy→happy etc., but e.g. a custom "Surprised" stays as-is).
const EXPRESSION_ALIASES: Record<string, string[]> = {
  happy: ["happy", "joy"],
  angry: ["angry"],
  sad: ["sad", "sorrow"],
  relaxed: ["relaxed", "fun"],
  surprised: ["surprised", "Surprised"],
  neutral: ["neutral"],
  blink: ["blink"],
  aa: ["aa", "a"],
};
const MOTION_SECONDS: Record<Motion, number> = { wave: 2.6, nod: 1.8, bow: 2.4 };

// Held poses, in logical (VRM 1.0) rig space: [x, y, z] Euler per bone,
// x/z mirrored by poseFlip for VRM 0.x at apply time. T-pose rest, so
// upper-arm z ≈ ∓1.22 lowers the arm to the side, negative lower-arm x
// bends the elbow forward. The stage lerps every value toward the
// selected pose, so switching poses glides instead of snapping; the
// transient motions （揮手／點頭／鞠躬） layer on top of the held pose.
type Vec3 = [number, number, number];
interface PoseParams {
  hipsY: number;
  hipsZ: number;
  hips: Vec3;
  spine: Vec3;
  chest: Vec3;
  neck: Vec3;
  head: Vec3;
  leftUpperArm: Vec3;
  rightUpperArm: Vec3;
  leftLowerArm: Vec3;
  rightLowerArm: Vec3;
  leftUpperLeg: Vec3;
  rightUpperLeg: Vec3;
  leftLowerLeg: Vec3;
  rightLowerLeg: Vec3;
  leftFoot: Vec3;
  rightFoot: Vec3;
}
const POSE_BONES = [
  "hips",
  "spine",
  "chest",
  "neck",
  "head",
  "leftUpperArm",
  "rightUpperArm",
  "leftLowerArm",
  "rightLowerArm",
  "leftUpperLeg",
  "rightUpperLeg",
  "leftLowerLeg",
  "rightLowerLeg",
  "leftFoot",
  "rightFoot",
] as const;

const POSES: Record<Pose, PoseParams> = {
  // 待機：雙手垂下
  idle: {
    hipsY: 0,
    hipsZ: 0,
    hips: [0, 0, 0],
    spine: [0, 0, 0],
    chest: [0, 0, 0],
    neck: [0, 0, 0],
    head: [0, 0, 0],
    leftUpperArm: [0, 0, -1.22],
    rightUpperArm: [0, 0, 1.22],
    leftLowerArm: [-0.18, 0, -0.08],
    rightLowerArm: [-0.18, 0, 0.08],
    leftUpperLeg: [0, 0, 0],
    rightUpperLeg: [0, 0, 0],
    leftLowerLeg: [0, 0, 0],
    rightLowerLeg: [0, 0, 0],
    leftFoot: [0, 0, 0],
    rightFoot: [0, 0, 0],
  },
  // 叉腰：英雄企姿，雙手叉腰、雙腳分開、挺胸抬頭
  hero: {
    hipsY: -0.015,
    hipsZ: 0,
    hips: [0, 0, 0],
    spine: [-0.04, 0, 0],
    chest: [-0.07, 0, 0],
    neck: [0, 0, 0],
    head: [-0.06, 0, 0],
    leftUpperArm: [-0.08, 0, -0.82],
    rightUpperArm: [-0.08, 0, 0.82],
    leftLowerArm: [-0.3, 0, -1.02],
    rightLowerArm: [-0.3, 0, 1.02],
    leftUpperLeg: [0, 0, 0.13],
    rightUpperLeg: [0, 0, -0.13],
    leftLowerLeg: [0, 0, 0],
    rightLowerLeg: [0, 0, 0],
    leftFoot: [0, 0, -0.13],
    rightFoot: [0, 0, 0.13],
  },
  // 敬禮：右手敬禮、左手叉腰
  salute: {
    hipsY: 0,
    hipsZ: 0,
    hips: [0, 0, 0],
    spine: [-0.03, 0, 0],
    chest: [-0.05, 0, 0],
    neck: [0, 0, 0],
    head: [-0.04, 0, 0],
    leftUpperArm: [-0.08, 0, -0.82],
    rightUpperArm: [-0.15, 0, -0.85],
    leftLowerArm: [-0.3, 0, -1.02],
    rightLowerArm: [-0.4, 0, -1.25],
    leftUpperLeg: [0, 0, 0.05],
    rightUpperLeg: [0, 0, -0.05],
    leftLowerLeg: [0, 0, 0],
    rightLowerLeg: [0, 0, 0],
    leftFoot: [0, 0, -0.05],
    rightFoot: [0, 0, 0.05],
  },
  // 跪姿：跪地扶地、臀抬高、腰背拱起、抬頭望前。真機截圖
  // 證明之前軀幹太水平（hips 1.42）加頸／頭大仰角，半身鏡頭
  // 由上方望落去只見頭頂同冚面嘅頭髮，塊面完全唔見。而家
  // 大幅收細：hips 屈曲減到 1.02、頸／頭各只仰 ~0.2，仰角
  // 分俾 spine/chest，淨頭部方向約水平偏上，塊面望向鏡頭；
  // 雙臂向前撐地、撐闊離開頭髮。低姿勢另外停 lookAt 扭頭、
  // 減頭髮 SpringBone 重力（見 animate），頭髮唔會冚面。
  kneeling: {
    hipsY: -0.42,
    hipsZ: 0,
    hips: [0.95, 0, 0],
    spine: [-0.34, 0, 0],
    chest: [-0.32, 0, 0],
    neck: [-0.3, 0, 0],
    head: [-0.28, 0, 0],
    leftUpperArm: [-1.2, 0, -0.9],
    rightUpperArm: [-1.2, 0, 0.9],
    leftLowerArm: [-0.15, 0, -0.05],
    rightLowerArm: [-0.15, 0, 0.05],
    leftUpperLeg: [-0.95, 0, 0.16],
    rightUpperLeg: [-0.95, 0, -0.16],
    leftLowerLeg: [1.95, 0, 0],
    rightLowerLeg: [1.95, 0, 0],
    leftFoot: [0.4, 0, -0.1],
    rightFoot: [0.4, 0, 0.1],
  },
  // 合十：雙手喺胸前合十、微微低頭
  prayer: {
    hipsY: 0,
    hipsZ: 0,
    hips: [0, 0, 0],
    spine: [0.08, 0, 0],
    chest: [0.06, 0, 0],
    neck: [0, 0, 0],
    head: [0.18, 0, 0],
    leftUpperArm: [-0.45, 0, -1.25],
    rightUpperArm: [-0.45, 0, 1.25],
    leftLowerArm: [-1.45, 0, -1.05],
    rightLowerArm: [-1.45, 0, 1.05],
    leftUpperLeg: [0, 0, 0.03],
    rightUpperLeg: [0, 0, -0.03],
    leftLowerLeg: [0, 0, 0],
    rightLowerLeg: [0, 0, 0],
    leftFoot: [0, 0, -0.03],
    rightFoot: [0, 0, 0.03],
  },
  // 彎腰：站立彎腰扶膝、臀向後翹、腰背拱起、抬頭望前
  standing: {
    hipsY: -0.05,
    hipsZ: -0.1,
    hips: [1.2, 0, 0],
    spine: [-0.18, 0, 0],
    chest: [-0.16, 0, 0],
    neck: [-0.28, 0, 0],
    head: [-0.3, 0, 0],
    leftUpperArm: [-0.8, 0, -1.18],
    rightUpperArm: [-0.8, 0, 1.18],
    leftLowerArm: [-0.25, 0, -0.05],
    rightLowerArm: [-0.25, 0, 0.05],
    leftUpperLeg: [-1.27, 0, 0.07],
    rightUpperLeg: [-1.27, 0, -0.07],
    leftLowerLeg: [0.12, 0, 0],
    rightLowerLeg: [0.12, 0, 0],
    leftFoot: [-0.2, 0, -0.07],
    rightFoot: [-0.2, 0, 0.07],
  },
};

function clonePose(params: PoseParams): PoseParams {
  const copy = { hipsY: params.hipsY, hipsZ: params.hipsZ } as PoseParams;
  for (const name of POSE_BONES) copy[name] = [...params[name]] as Vec3;
  return copy;
}

// Joint-angle pose → rig-space delta over the base pose. Idle reference:
// armOut 20° is arms hanging (upper-arm z ∓1.22 from T-pose), armForward
// 5°, forearmBend 15°. Forward arm raise is negative x, elbow bend is
// negative lower-arm x, forearm-in pulls the forearm across the body
// (left z negative, right z positive, as in prayer/hero).
interface JointDelta {
  hipsY: number;
  hipsX: number;
  bones: Partial<Record<(typeof POSE_BONES)[number], Vec3>>;
  leftWrist: number;
  rightWrist: number;
}
const ZERO_DELTA: JointDelta = { hipsY: 0, hipsX: 0, bones: {}, leftWrist: 0, rightWrist: 0 };

function deltaFromJointPose(pose: JointPose): JointDelta {
  const rad = (deg: number) => (deg * Math.PI) / 180;
  return {
    hipsY: pose.hipsHeight / 100,
    hipsX: rad(pose.hipsSway) * 0.35,
    bones: {
      hips: [0, 0, rad(pose.hipsSway)],
      spine: [rad(pose.spinePitch), rad(pose.spineYaw), rad(pose.spineRoll)],
      chest: [rad(pose.chestPitch), rad(pose.chestYaw), rad(pose.spineRoll) * 0.5],
      head: [rad(pose.headPitch), rad(pose.headYaw), rad(pose.headRoll)],
      leftUpperArm: [
        -rad(pose.leftArmForward - 5),
        0,
        rad(pose.leftArmOut - 20),
      ],
      rightUpperArm: [
        -rad(pose.rightArmForward - 5),
        0,
        -rad(pose.rightArmOut - 20),
      ],
      leftLowerArm: [-rad(pose.leftForearmBend - 15), 0, -rad(pose.leftForearmIn)],
      rightLowerArm: [-rad(pose.rightForearmBend - 15), 0, rad(pose.rightForearmIn)],
    },
    leftWrist: -rad(pose.leftWrist),
    rightWrist: -rad(pose.rightWrist),
  };
}

function cloneDelta(delta: JointDelta): JointDelta {
  const bones: JointDelta["bones"] = {};
  for (const name of POSE_BONES) {
    const value = delta.bones[name];
    if (value) bones[name] = [...value] as Vec3;
  }
  return { hipsY: delta.hipsY, hipsX: delta.hipsX, bones, leftWrist: delta.leftWrist, rightWrist: delta.rightWrist };
}

// Camera orbit: azimuth turns freely around the character, elevation is
// clamped so the camera never goes under the floor or fully top-down, and
// scale zooms relative to the current 半身／全身 framing distance.
const DEFAULT_ELEVATION = 0.06;
const MIN_ELEVATION = -0.12;
const MAX_ELEVATION = 1.05;
const MIN_SCALE = 0.45;
const MAX_SCALE = 2.6;
const ROTATE_STEP = 0.45;
const TILT_STEP = 0.18;

type CameraAction =
  | "rotateLeft"
  | "rotateRight"
  | "raise"
  | "lower"
  | "zoomIn"
  | "zoomOut"
  | "reset";

const CAMERA_BUTTONS: { action: CameraAction; label: string; paths: string[] }[] = [
  {
    action: "rotateLeft",
    label: "鏡頭左轉",
    paths: ["M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8", "M3 3v5h5"],
  },
  {
    action: "rotateRight",
    label: "鏡頭右轉",
    paths: ["M21 12a9 9 0 1 1-9-9 9.75 9.75 0 0 1 6.74 2.74L21 8", "M21 3v5h-5"],
  },
  { action: "raise", label: "鏡頭升高", paths: ["m6 15 6-6 6 6"] },
  { action: "lower", label: "鏡頭降低", paths: ["m6 9 6 6 6-6"] },
  { action: "zoomIn", label: "鏡頭拉近", paths: ["M12 5v14", "M5 12h14"] },
  { action: "zoomOut", label: "鏡頭拉遠", paths: ["M5 12h14"] },
];

// 編舞偏移（rig space 邏輯角度，rad）：跟拍子 phase（以拍計）
// 出每個骨嘅偏移，全部夾喺安全幅度，唔穿模。花式每 4 拍轉、
// 用 smoothstep 喺小節頭半拍混過去，唔會 snap。
interface ActivityOffsets {
  hipsX: number;
  hipsY: number;
  bones: Partial<Record<(typeof POSE_BONES)[number], Vec3>>;
}
const ZERO_OFFSETS: ActivityOffsets = { hipsX: 0, hipsY: 0, bones: {} };
function smoothstep(x: number): number {
  const c = Math.min(1, Math.max(0, x));
  return c * c * (3 - 2 * c);
}
function activityOffsets(mode: ActivityMode, b: number, amp: number): ActivityOffsets {
  const pi = Math.PI;
  const sway = Math.sin(pi * b); // 兩拍一個左右循環
  const beatDip = 0.5 + 0.5 * Math.cos(2 * pi * b); // 正拍沉低
  const bar = Math.floor(b / 4);
  const inBar = b - bar * 4;
  const pattern = ((bar % 4) + 4) % 4;
  const blendIn = smoothstep(inBar / 0.5);
  const o: ActivityOffsets = { hipsX: 0, hipsY: 0, bones: {} };
  const set = (name: (typeof POSE_BONES)[number], v: Vec3) => {
    o.bones[name] = [v[0] * amp, v[1] * amp, v[2] * amp];
  };
  if (mode === "sway") {
    const slow = Math.sin(pi * b * 0.5);
    o.hipsX = slow * 0.04 * amp;
    o.hipsY = -0.008 * amp + Math.sin(pi * b) * 0.006 * amp;
    set("hips", [0, slow * 0.06, slow * 0.07]);
    set("spine", [0.02, -slow * 0.05, -slow * 0.05]);
    set("chest", [0, -slow * 0.04, -slow * 0.04]);
    set("head", [0.03, slow * 0.08, slow * 0.1]);
    set("leftUpperArm", [-0.15 - slow * 0.12, 0, 0.35 + slow * 0.18]);
    set("rightUpperArm", [-0.15 + slow * 0.12, 0, -0.35 + slow * 0.18]);
    set("leftLowerArm", [-0.35 + Math.sin(pi * b + 1) * 0.15, 0, -0.15]);
    set("rightLowerArm", [-0.35 + Math.sin(pi * b + 2.2) * 0.15, 0, 0.15]);
    return o;
  }
  if (mode === "clap") {
    const meet = Math.pow(0.5 + 0.5 * Math.cos(2 * pi * b), 1.5);
    o.hipsX = sway * 0.018 * amp;
    o.hipsY = (-0.01 - beatDip * 0.014) * amp;
    set("hips", [0, 0, sway * 0.04]);
    set("spine", [0.04 + beatDip * 0.03, sway * 0.04, 0]);
    set("chest", [0.03, sway * 0.03, 0]);
    set("head", [0.05 + beatDip * 0.06, sway * 0.06, sway * 0.05]);
    set("leftUpperArm", [-0.55, 0, 0.28 - meet * 0.1]);
    set("rightUpperArm", [-0.55, 0, -0.28 + meet * 0.1]);
    set("leftLowerArm", [-0.75 - meet * 0.25, 0, -0.55 - meet * 0.35]);
    set("rightLowerArm", [-0.75 - meet * 0.25, 0, 0.55 + meet * 0.35]);
    set("leftUpperLeg", [-0.06 * Math.max(0, sway), 0, 0.03]);
    set("rightUpperLeg", [-0.06 * Math.max(0, -sway), 0, -0.03]);
    return o;
  }
  if (mode === "march") {
    const liftL = Math.max(0, Math.sin(pi * b));
    const liftR = Math.max(0, -Math.sin(pi * b));
    o.hipsX = sway * 0.02 * amp;
    o.hipsY = (-0.012 - beatDip * 0.02 + Math.abs(Math.sin(pi * b)) * 0.012) * amp;
    set("hips", [0.03, sway * 0.07, sway * 0.05]);
    set("spine", [0.06, -sway * 0.06, -sway * 0.03]);
    set("chest", [0.03, -sway * 0.05, 0]);
    set("head", [0.02 + beatDip * 0.04, sway * 0.05, sway * 0.04]);
    set("leftUpperArm", [sway * 0.55, 0, 0.12]);
    set("rightUpperArm", [-sway * 0.55, 0, -0.12]);
    set("leftLowerArm", [-0.55 - Math.max(0, -sway) * 0.4, 0, -0.08]);
    set("rightLowerArm", [-0.55 - Math.max(0, sway) * 0.4, 0, 0.08]);
    set("leftUpperLeg", [-0.62 * liftL, 0, 0.02]);
    set("rightUpperLeg", [-0.62 * liftR, 0, -0.02]);
    set("leftLowerLeg", [0.85 * liftL, 0, 0]);
    set("rightLowerLeg", [0.85 * liftR, 0, 0]);
    set("leftFoot", [0.25 * liftL, 0, 0]);
    set("rightFoot", [0.25 * liftR, 0, 0]);
    return o;
  }
  if (mode === "workout") {
    // 兩拍一個深蹲，八拍一組；第二組加推手上去。
    const squat = 0.5 - 0.5 * Math.cos(pi * b);
    const press = pattern >= 2 ? squat : 0;
    o.hipsY = (-0.13 * squat) * amp;
    o.hipsX = Math.sin(pi * b * 0.25) * 0.008 * amp;
    set("hips", [0.32 * squat, 0, 0]);
    set("spine", [0.22 * squat, 0, 0]);
    set("chest", [0.1 * squat, 0, 0]);
    set("head", [-0.18 * squat, 0, 0]);
    set("leftUpperArm", [-0.9 * squat - press * 0.7, 0, 0.15 + press * 0.5]);
    set("rightUpperArm", [-0.9 * squat - press * 0.7, 0, -0.15 - press * 0.5]);
    set("leftLowerArm", [-0.2 - press * 0.5, 0, -0.1]);
    set("rightLowerArm", [-0.2 - press * 0.5, 0, 0.1]);
    set("leftUpperLeg", [-0.55 * squat, 0, 0.09]);
    set("rightUpperLeg", [-0.55 * squat, 0, -0.09]);
    set("leftLowerLeg", [0.8 * squat, 0, 0]);
    set("rightLowerLeg", [0.8 * squat, 0, 0]);
    set("leftFoot", [-0.3 * squat, 0, -0.09]);
    set("rightFoot", [-0.3 * squat, 0, 0.09]);
    return o;
  }
  // dance / spin 共用 groove；spin 嘅整圈旋轉喺 animate 度累積。
  const liftL = Math.max(0, Math.sin(pi * b));
  const liftR = Math.max(0, -Math.sin(pi * b));
  const turn = Math.sin((pi * b) / 4) * 0.32; // 八拍來回轉身
  o.hipsX = sway * 0.045 * amp;
  o.hipsY = (-0.016 - beatDip * 0.026 + Math.abs(Math.sin(pi * b)) * 0.01) * amp;
  set("hips", [0.04, turn, sway * 0.1]);
  set("spine", [0.05 + beatDip * 0.04, -turn * 0.55 - sway * 0.06, -sway * 0.06]);
  set("chest", [0.03 + beatDip * 0.03, -turn * 0.4, -sway * 0.07]);
  set("head", [
    0.03 + beatDip * 0.07,
    -turn * 0.5 + sway * 0.07,
    sway * 0.09 + Math.sin(pi * b * 0.5) * 0.05,
  ]);
  // 手臂花式（每小節一種，blendIn 混入）：
  // 0 交替舉手波浪、1 雙手舉高左右擺、2 交替指向側邊、3 胸前交叉開合
  const waveL = 0.5 + 0.5 * Math.sin(pi * b);
  const waveR = 0.5 - 0.5 * Math.sin(pi * b);
  const armPatterns: Record<string, Vec3>[] = [
    {
      leftUpperArm: [-0.25 - waveL * 0.35, 0, 0.35 + waveL * 1.05],
      rightUpperArm: [-0.25 - waveR * 0.35, 0, -0.35 - waveR * 1.05],
      leftLowerArm: [-0.35 - waveL * 0.55 + Math.sin(2 * pi * b) * 0.18, 0, -0.12],
      rightLowerArm: [-0.35 - waveR * 0.55 - Math.sin(2 * pi * b) * 0.18, 0, 0.12],
    },
    {
      leftUpperArm: [-0.35, 0, 1.85 + sway * 0.3],
      rightUpperArm: [-0.35, 0, -1.85 + sway * 0.3],
      leftLowerArm: [-0.3 + Math.sin(2 * pi * b) * 0.3, 0, -0.2],
      rightLowerArm: [-0.3 - Math.sin(2 * pi * b) * 0.3, 0, 0.2],
    },
    {
      leftUpperArm: [-0.15 - liftR * 0.5, 0, 0.3 + liftL * 1.15],
      rightUpperArm: [-0.15 - liftL * 0.5, 0, -0.3 - liftR * 1.15],
      leftLowerArm: [-0.15 - liftR * 0.9, 0, -0.1 - liftR * 0.3],
      rightLowerArm: [-0.15 - liftL * 0.9, 0, 0.1 + liftL * 0.3],
    },
    {
      leftUpperArm: [-0.65 - beatDip * 0.2, 0, 0.55 - sway * 0.35],
      rightUpperArm: [-0.65 - beatDip * 0.2, 0, -0.55 - sway * 0.35],
      leftLowerArm: [-0.85, 0, -0.65 + sway * 0.4],
      rightLowerArm: [-0.85, 0, 0.65 + sway * 0.4],
    },
  ];
  const current = armPatterns[pattern] ?? armPatterns[0]!;
  const previous = armPatterns[(pattern + 3) % 4] ?? current;
  for (const name of ["leftUpperArm", "rightUpperArm", "leftLowerArm", "rightLowerArm"] as const) {
    const cur = current[name] ?? [0, 0, 0];
    const prev = previous[name] ?? cur;
    set(name, [
      prev[0] + (cur[0] - prev[0]) * blendIn,
      prev[1] + (cur[1] - prev[1]) * blendIn,
      prev[2] + (cur[2] - prev[2]) * blendIn,
    ]);
  }
  if (mode === "spin") {
    set("leftUpperArm", [-0.2, 0, 1.25]);
    set("rightUpperArm", [-0.2, 0, -1.25]);
    set("leftLowerArm", [-0.25, 0, -0.15]);
    set("rightLowerArm", [-0.25, 0, 0.15]);
  }
  set("leftUpperLeg", [-0.3 * liftL, 0, 0.05 + sway * 0.04]);
  set("rightUpperLeg", [-0.3 * liftR, 0, -0.05 + sway * 0.04]);
  set("leftLowerLeg", [0.42 * liftL + beatDip * 0.08, 0, 0]);
  set("rightLowerLeg", [0.42 * liftR + beatDip * 0.08, 0, 0]);
  set("leftFoot", [0.18 * liftL - beatDip * 0.06, 0, -0.04]);
  set("rightFoot", [0.18 * liftR - beatDip * 0.06, 0, 0.04]);
  return o;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function envelope(t: number, total: number): number {
  const fade = 0.35;
  if (t < 0 || t > total) return 0;
  if (t < fade) return t / fade;
  if (t > total - fade) return Math.max(0, (total - t) / fade);
  return 1;
}

// ---------------------------------------------------------------------------
// 自主生命層（永不停）：以前微動作幅度得 ~1°，肉眼等於定格等，
// 耐冇對話仲會 decay 收細。而家三層一齊行、永遠有嘢郁緊：
// (1) 連續底層：呼吸、重心左右移、臀擺、肩／頭微動、視線遊走
//     再返嚟、眨眼、SpringBone，幅度大到睇得出（頭 ±6°、重心
//     ±3cm 級），幾條唔同頻率 sine 疊埋，任何一刻都有導數；
// (2) 自發小動作 sequencer：每 3.5–7 秒（隨機）自己做一個
//     2.2–4 秒嘅小動作（撥頭髮、伸懶腰、望四周、換企姿、
//     細步、叉腰、側伸展、深呼吸開胸、轉膊、垂眼諗嘢…），
//     左右隨機、唔重複上一個，入／出平滑，動作之間底層照郁；
// (3) 狀態層：等個腦／語音＝思考動作（側頭、望上、手托下巴、
//     輕敲前臂、腳尖輕點），界王打字＝傾身望住佢、間中點頭。
// 情緒／intensity 只縮放幅度同頻率，永遠唔歸零；跳舞等活動
// 進行中自發動作讓路（底層保留少少），低姿勢（跪／彎腰）
// 大幅縮細手腳幅度唔穿模。RAF 唔受對話狀態影響；切返前景
// 即刻重置時鐘兼排一個小動作，唔會凍住。
// ---------------------------------------------------------------------------
type IdleGestureKind =
  | "hair"
  | "stretch"
  | "lookAround"
  | "handOnHip"
  | "smallStep"
  | "sideStretch"
  | "deepBreath"
  | "shoulderRoll"
  | "glanceDown"
  | "turnCheck";
const IDLE_GESTURES: { kind: IdleGestureKind; label: string; seconds: number }[] = [
  { kind: "hair", label: "撥頭髮", seconds: 2.8 },
  { kind: "stretch", label: "伸懶腰", seconds: 3.6 },
  { kind: "lookAround", label: "望吓四周", seconds: 3.2 },
  { kind: "handOnHip", label: "換叉腰企姿", seconds: 3.4 },
  { kind: "smallStep", label: "踏一小步", seconds: 2.4 },
  { kind: "sideStretch", label: "側身伸展", seconds: 3.4 },
  { kind: "deepBreath", label: "深呼吸", seconds: 3.8 },
  { kind: "shoulderRoll", label: "轉吓膊頭", seconds: 3.0 },
  { kind: "glanceDown", label: "垂眼諗嘢", seconds: 2.8 },
  { kind: "turnCheck", label: "擰身望吓", seconds: 3.0 },
];
interface LifeOffsets {
  hipsX: number;
  hipsY: number;
  hipsZ: number;
  bones: Partial<Record<(typeof POSE_BONES)[number], Vec3>>;
}
function emptyLife(): LifeOffsets {
  return { hipsX: 0, hipsY: 0, hipsZ: 0, bones: {} };
}
function addLifeBone(o: LifeOffsets, name: (typeof POSE_BONES)[number], v: Vec3): void {
  const cur = o.bones[name] ?? [0, 0, 0];
  o.bones[name] = [cur[0] + v[0], cur[1] + v[1], cur[2] + v[2]];
}
// u＝0–1 進度，side＝±1（邊一邊做），amp＝整體幅度（情緒／
// intensity／低姿勢／活動讓路之後嘅值，永遠 > 0）。
function idleGestureOffsets(
  kind: IdleGestureKind,
  u: number,
  side: number,
  amp: number,
): LifeOffsets {
  const o = emptyLife();
  // 入 25%／出 25% 平滑，中間保持，唔 snap 唔停頓。
  const env = smoothstep(u / 0.25) * smoothstep((1 - u) / 0.25);
  const e = env * amp;
  const s = side;
  const set = (name: (typeof POSE_BONES)[number], v: Vec3) =>
    addLifeBone(o, name, [v[0] * e, v[1] * e, v[2] * e]);
  switch (kind) {
    case "hair":
      // 一隻手舉去頭邊撥頭髮，頭輕輕挨向嗰隻手。
      if (s > 0) {
        set("leftUpperArm", [-0.6, 0, 1.0]);
        set("leftLowerArm", [-1.25, 0, -0.6]);
        set("rightUpperArm", [-0.12, 0, -0.18]);
        set("rightLowerArm", [-0.3, 0, 0.12]);
      } else {
        set("rightUpperArm", [-0.6, 0, -1.0]);
        set("rightLowerArm", [-1.25, 0, 0.6]);
        set("leftUpperArm", [-0.12, 0, 0.18]);
        set("leftLowerArm", [-0.3, 0, -0.12]);
      }
      set("head", [-0.06, s * 0.22, s * 0.16]);
      set("neck", [0, s * 0.1, s * 0.06]);
      set("chest", [-0.03, s * 0.12, s * 0.05]);
      o.hipsX = s * 0.016 * e;
      o.hipsY = 0.008 * e;
      break;
    case "stretch":
      set("leftUpperArm", [-0.3, 0, 1.65]);
      set("rightUpperArm", [-0.3, 0, -1.65]);
      set("leftLowerArm", [-0.35, 0, -0.25]);
      set("rightLowerArm", [-0.35, 0, 0.25]);
      set("spine", [-0.1, 0, 0]);
      set("chest", [-0.12, 0, 0]);
      set("head", [-0.16, 0, Math.sin(u * Math.PI * 2) * 0.05]);
      o.hipsY = 0.022 * e;
      break;
    case "lookAround":
      set("head", [-0.04, s * 0.58, s * 0.08]);
      set("neck", [0, s * 0.24, 0]);
      set("chest", [0.02, s * 0.26, 0]);
      set("spine", [0, s * 0.14, 0]);
      set("leftUpperArm", [-0.1, 0, 0.16]);
      set("rightUpperArm", [-0.1, 0, -0.16]);
      o.hipsX = s * 0.014 * e;
      break;
    case "handOnHip":
      if (s > 0) {
        set("leftUpperArm", [-0.06, 0, 0.48]);
        set("leftLowerArm", [-0.3, 0, -1.0]);
        set("rightUpperArm", [0.08, 0, -0.14]);
        set("rightLowerArm", [-0.22, 0, 0.1]);
        set("rightUpperLeg", [-0.1, 0, -0.05]);
        set("rightLowerLeg", [0.16, 0, 0]);
      } else {
        set("rightUpperArm", [-0.06, 0, -0.48]);
        set("rightLowerArm", [-0.3, 0, 1.0]);
        set("leftUpperArm", [0.08, 0, 0.14]);
        set("leftLowerArm", [-0.22, 0, -0.1]);
        set("leftUpperLeg", [-0.1, 0, 0.05]);
        set("leftLowerLeg", [0.16, 0, 0]);
      }
      set("hips", [0, s * 0.1, s * 0.09]);
      set("spine", [-0.03, -s * 0.06, -s * 0.06]);
      set("chest", [-0.04, -s * 0.05, -s * 0.04]);
      set("head", [-0.05, -s * 0.12, -s * 0.06]);
      o.hipsX = s * 0.034 * e;
      o.hipsY = -0.012 * e;
      break;
    case "smallStep": {
      const lift = Math.sin(Math.PI * u);
      if (s > 0) {
        set("leftUpperLeg", [-0.42 * lift, 0, 0.05]);
        set("leftLowerLeg", [0.55 * lift, 0, 0]);
        set("leftFoot", [0.2 * lift, 0, -0.03]);
        set("rightUpperArm", [-0.4 * lift, 0, -0.14]);
        set("leftUpperArm", [0.3 * lift, 0, 0.14]);
      } else {
        set("rightUpperLeg", [-0.42 * lift, 0, -0.05]);
        set("rightLowerLeg", [0.55 * lift, 0, 0]);
        set("rightFoot", [0.2 * lift, 0, 0.03]);
        set("leftUpperArm", [-0.4 * lift, 0, 0.14]);
        set("rightUpperArm", [0.3 * lift, 0, -0.14]);
      }
      set("leftLowerArm", [-0.3, 0, -0.1]);
      set("rightLowerArm", [-0.3, 0, 0.1]);
      set("hips", [0.03, s * 0.08, s * 0.06]);
      set("chest", [0.04, -s * 0.08, -s * 0.04]);
      set("head", [0.02, s * 0.1, 0]);
      o.hipsX = -s * 0.026 * e;
      o.hipsY = (-0.014 + lift * 0.02) * e;
      o.hipsZ = 0.03 * e;
      break;
    }
    case "sideStretch":
      if (s > 0) {
        set("leftUpperArm", [-0.15, 0, 1.8]);
        set("leftLowerArm", [-0.2, 0, -0.35]);
        set("rightUpperArm", [0.1, 0, -0.1]);
        set("rightLowerArm", [-0.15, 0, 0.08]);
      } else {
        set("rightUpperArm", [-0.15, 0, -1.8]);
        set("rightLowerArm", [-0.2, 0, 0.35]);
        set("leftUpperArm", [0.1, 0, 0.1]);
        set("leftLowerArm", [-0.15, 0, -0.08]);
      }
      set("spine", [0, 0, s * 0.2]);
      set("chest", [0, 0, s * 0.18]);
      set("head", [0, 0, s * 0.14]);
      set("hips", [0, 0, -s * 0.06]);
      o.hipsX = -s * 0.028 * e;
      o.hipsY = 0.01 * e;
      break;
    case "deepBreath": {
      const swell = Math.sin(Math.PI * u);
      set("leftUpperArm", [0.24, 0, 0.5]);
      set("rightUpperArm", [0.24, 0, -0.5]);
      set("leftLowerArm", [-0.18, 0, -0.14]);
      set("rightLowerArm", [-0.18, 0, 0.14]);
      set("spine", [-0.07, 0, 0]);
      set("chest", [-0.13, 0, 0]);
      set("head", [-0.12, s * 0.08, 0]);
      o.hipsY = (0.006 + swell * 0.014) * e;
      break;
    }
    case "shoulderRoll": {
      const roll = Math.sin(u * Math.PI * 4);
      const roll2 = Math.cos(u * Math.PI * 4);
      set("chest", [roll2 * 0.06, roll * 0.07, roll * 0.05]);
      set("spine", [roll2 * 0.04, 0, roll * 0.03]);
      set("head", [roll2 * 0.05, roll * 0.1, roll * 0.07]);
      set("leftUpperArm", [roll * 0.22, 0, 0.2 + roll2 * 0.1]);
      set("rightUpperArm", [-roll * 0.22, 0, -0.2 + roll2 * 0.1]);
      set("leftLowerArm", [-0.35 + roll2 * 0.15, 0, -0.12]);
      set("rightLowerArm", [-0.35 - roll2 * 0.15, 0, 0.12]);
      o.hipsX = roll * 0.018 * e;
      o.hipsY = Math.abs(roll) * 0.008 * e;
      break;
    }
    case "glanceDown":
      set("head", [0.3, s * 0.18, s * 0.1]);
      set("neck", [0.12, s * 0.08, 0]);
      set("chest", [0.1, s * 0.06, 0]);
      set("spine", [0.07, 0, 0]);
      set("leftUpperArm", [-0.32, 0, 0.2]);
      set("rightUpperArm", [-0.32, 0, -0.2]);
      set("leftLowerArm", [-0.7, 0, -0.45]);
      set("rightLowerArm", [-0.7, 0, 0.45]);
      o.hipsY = -0.01 * e;
      break;
    case "turnCheck":
      set("hips", [0, s * 0.38, 0]);
      set("spine", [0, s * 0.16, 0]);
      set("chest", [0, -s * 0.1, 0]);
      set("head", [-0.03, -s * 0.42, -s * 0.05]);
      set("neck", [0, -s * 0.16, 0]);
      set("leftUpperArm", [-0.14, 0, 0.22]);
      set("rightUpperArm", [-0.14, 0, -0.22]);
      set("leftLowerArm", [-0.4, 0, -0.16]);
      set("rightLowerArm", [-0.4, 0, 0.16]);
      o.hipsX = s * 0.02 * e;
      break;
  }
  return o;
}

// ---------------------------------------------------------------------------
// 酒店房背景：成間房用 Three.js geometry 起喺角色後面（床、床頭板、
// 床頭櫃燈、夜景窗連窗簾、牆板、地毯、木地板），鏡頭 orbit 嗰陣
// 房間跟住轉，唔係一張平面圖。牆用單面 plane 向房內，鏡頭轉到房
// 外面嗰陣牆自動 culled，唔會遮住角色。燈光：暖色 key light（影）
// ＋兩盞床頭燈 point light（輕微閃爍＋glow sprite）＋窗外冷色 rim
// ＋天花 cove 燈帶；地板半反光加燈光倒影 streak。
// ---------------------------------------------------------------------------

function canvasTexture(
  width: number,
  height: number,
  draw: (ctx: CanvasRenderingContext2D, w: number, h: number) => void,
): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (ctx) draw(ctx, width, height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

function glowTexture(): THREE.CanvasTexture {
  return canvasTexture(128, 128, (ctx, w, h) => {
    const gradient = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    gradient.addColorStop(0, "rgba(255,214,160,1)");
    gradient.addColorStop(0.35, "rgba(255,170,90,0.45)");
    gradient.addColorStop(1, "rgba(255,140,60,0)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, w, h);
  });
}

interface HotelRoom {
  group: THREE.Group;
  lampLights: THREE.PointLight[];
  lampGlows: THREE.SpriteMaterial[];
  lampBulbs: THREE.MeshStandardMaterial[];
  lampShades: THREE.MeshStandardMaterial[];
}

function buildHotelRoom(): HotelRoom {
  const group = new THREE.Group();
  const lampLights: THREE.PointLight[] = [];
  const lampGlows: THREE.SpriteMaterial[] = [];
  const lampBulbs: THREE.MeshStandardMaterial[] = [];
  const lampShades: THREE.MeshStandardMaterial[] = [];

  const std = (
    color: number,
    roughness = 0.85,
    metalness = 0,
    extra: Partial<THREE.MeshStandardMaterialParameters> = {},
  ) => new THREE.MeshStandardMaterial({ color, roughness, metalness, ...extra });

  const add = (
    mesh: THREE.Mesh,
    x: number,
    y: number,
    z: number,
    cast = false,
    receive = true,
  ): THREE.Mesh => {
    mesh.position.set(x, y, z);
    mesh.castShadow = cast;
    mesh.receiveShadow = receive;
    group.add(mesh);
    return mesh;
  };
  const box = (
    w: number,
    h: number,
    d: number,
    mat: THREE.Material,
    x: number,
    y: number,
    z: number,
    cast = false,
  ) => add(new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat), x, y, z, cast);
  const cyl = (
    rTop: number,
    rBottom: number,
    h: number,
    mat: THREE.Material,
    x: number,
    y: number,
    z: number,
    segments = 20,
  ) =>
    add(
      new THREE.Mesh(new THREE.CylinderGeometry(rTop, rBottom, h, segments), mat),
      x,
      y,
      z,
    );

  // --- 地板：木紋 canvas texture，半反光食燈光 specular ---
  const woodTex = canvasTexture(512, 512, (ctx, w, h) => {
    ctx.fillStyle = "#5a3d28";
    ctx.fillRect(0, 0, w, h);
    const rows = 8;
    for (let r = 0; r < rows; r++) {
      const y = (r * h) / rows;
      const shade = 0.86 + ((r * 37) % 10) / 40;
      ctx.fillStyle = `rgb(${Math.round(104 * shade)},${Math.round(72 * shade)},${Math.round(46 * shade)})`;
      ctx.fillRect(0, y, w, h / rows - 2);
      ctx.strokeStyle = "rgba(40,24,14,0.55)";
      for (let g = 0; g < 14; g++) {
        const gy = y + 4 + ((g * 53 + r * 29) % (h / rows - 8));
        ctx.beginPath();
        ctx.moveTo(0, gy);
        ctx.bezierCurveTo(w * 0.3, gy + 2, w * 0.6, gy - 2, w, gy + 1);
        ctx.stroke();
      }
      ctx.fillStyle = "rgba(30,18,10,0.8)";
      ctx.fillRect(((r * 197) % w), y, 3, h / rows - 2);
    }
  });
  woodTex.wrapS = THREE.RepeatWrapping;
  woodTex.wrapT = THREE.RepeatWrapping;
  woodTex.repeat.set(2.2, 2);
  const floor = add(
    new THREE.Mesh(
      new THREE.PlaneGeometry(7.4, 6.6),
      new THREE.MeshStandardMaterial({
        map: woodTex,
        roughness: 0.32,
        metalness: 0.25,
      }),
    ),
    0,
    0,
    0.35,
  );
  floor.rotation.x = -Math.PI / 2;

  // 燈光喺地板嘅倒影 streak（additive 漸變平面，唔使真 Reflector）
  const glowTex = glowTexture();
  const streak = (x: number, z: number, w: number, len: number, opacity: number) => {
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(w, len),
      new THREE.MeshBasicMaterial({
        map: glowTex,
        transparent: true,
        opacity,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(x, 0.012, z);
    mesh.renderOrder = 2;
    group.add(mesh);
  };
  streak(-1.5, -1.55, 0.85, 1.9, 0.16);
  streak(1.5, -1.55, 0.85, 1.9, 0.16);
  streak(0, -1.35, 2.6, 2.2, 0.07);

  // --- 地毯（橢圓，角色企喺上面） ---
  const rugTex = canvasTexture(512, 384, (ctx, w, h) => {
    ctx.fillStyle = "#4a2438";
    ctx.fillRect(0, 0, w, h);
    ctx.strokeStyle = "#c9a15c";
    ctx.lineWidth = 6;
    ctx.strokeRect(18, 18, w - 36, h - 36);
    ctx.strokeStyle = "rgba(201,161,92,0.5)";
    ctx.lineWidth = 2;
    ctx.strokeRect(38, 38, w - 76, h - 76);
    ctx.fillStyle = "rgba(233,201,160,0.16)";
    for (let i = 0; i < 7; i++) {
      for (let j = 0; j < 5; j++) {
        const cx = 70 + i * 62;
        const cy = 58 + j * 66;
        ctx.beginPath();
        ctx.moveTo(cx, cy - 16);
        ctx.lineTo(cx + 16, cy);
        ctx.lineTo(cx, cy + 16);
        ctx.lineTo(cx - 16, cy);
        ctx.closePath();
        ctx.fill();
      }
    }
  });
  const rug = add(
    new THREE.Mesh(
      new THREE.CircleGeometry(1.55, 48),
      new THREE.MeshStandardMaterial({ map: rugTex, roughness: 0.95 }),
    ),
    0,
    0.006,
    -0.25,
  );
  rug.rotation.x = -Math.PI / 2;
  rug.scale.set(1.25, 0.92, 1);

  // --- 牆身：暖灰牆＋牆板線條＋踢腳線（單面，房外 culled） ---
  const wallMat = std(0x7e6c5c, 0.94);
  const wallDark = std(0x66584c, 0.94);
  const trimMat = std(0xa68a6d, 0.8);
  const backWall = add(new THREE.Mesh(new THREE.PlaneGeometry(7.4, 3.2), wallMat), 0, 1.6, -2.72);
  backWall.receiveShadow = true;
  const leftWall = add(new THREE.Mesh(new THREE.PlaneGeometry(6.6, 3.2), wallDark), -3.55, 1.6, 0.35);
  leftWall.rotation.y = Math.PI / 2;
  const rightWall = add(new THREE.Mesh(new THREE.PlaneGeometry(6.6, 3.2), wallDark), 3.55, 1.6, 0.35);
  rightWall.rotation.y = -Math.PI / 2;
  const ceiling = add(
    new THREE.Mesh(new THREE.PlaneGeometry(7.4, 6.6), std(0x9b8874, 0.95)),
    0,
    3.18,
    0.35,
    false,
    false,
  );
  ceiling.rotation.x = Math.PI / 2;
  // 踢腳線
  box(7.4, 0.12, 0.03, trimMat, 0, 0.06, -2.7);
  const skirtL = box(0.03, 0.12, 6.6, trimMat, -3.53, 0.06, 0.35);
  skirtL.receiveShadow = true;
  box(0.03, 0.12, 6.6, trimMat, 3.53, 0.06, 0.35);
  // 牆板框（後牆兩側＋側牆）
  const panelFrame = (cx: number, cy: number, w: number, h: number, z: number) => {
    const t = 0.035;
    box(w, t, 0.025, trimMat, cx, cy + h / 2, z);
    box(w, t, 0.025, trimMat, cx, cy - h / 2, z);
    box(t, h, 0.025, trimMat, cx - w / 2, cy, z);
    box(t, h, 0.025, trimMat, cx + w / 2, cy, z);
  };
  panelFrame(-2.95, 1.75, 0.95, 2.1, -2.7);
  panelFrame(2.95, 1.75, 0.95, 2.1, -2.7);
  for (const side of [-1, 1]) {
    for (const cz of [-1.7, 0.1, 1.9]) {
      const t = 0.035;
      const x = side * 3.53;
      box(0.025, t, 1.5, trimMat, x, 2.75, cz + 0.35);
      box(0.025, t, 1.5, trimMat, x, 0.55, cz + 0.35);
      box(0.025, 2.2, t, trimMat, x, 1.65, cz + 0.35 - 0.75);
      box(0.025, 2.2, t, trimMat, x, 1.65, cz + 0.35 + 0.75);
    }
  }
  // 天花 cove 燈帶（emissive 暖光條）
  const coveMat = std(0xffc98a, 0.6, 0, {
    emissive: 0xffa050,
    emissiveIntensity: 1.6,
  });
  box(6.9, 0.045, 0.045, coveMat, 0, 3.02, -2.6, false).receiveShadow = false;
  box(0.045, 0.045, 5.6, coveMat, -3.42, 3.02, 0.2, false).receiveShadow = false;
  box(0.045, 0.045, 5.6, coveMat, 3.42, 3.02, 0.2, false).receiveShadow = false;

  // --- 夜景窗（床頭後面成幅落地窗） ---
  const cityTex = canvasTexture(1024, 512, (ctx, w, h) => {
    const sky = ctx.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, "#0a1030");
    sky.addColorStop(0.55, "#1b2a55");
    sky.addColorStop(1, "#3a3f6b");
    ctx.fillStyle = sky;
    ctx.fillRect(0, 0, w, h);
    // 星
    ctx.fillStyle = "rgba(255,255,255,0.8)";
    for (let i = 0; i < 130; i++) {
      const sx = (i * 173) % w;
      const sy = (i * 97) % (h * 0.45);
      ctx.fillRect(sx, sy, i % 5 === 0 ? 2.4 : 1.4, i % 5 === 0 ? 2.4 : 1.4);
    }
    // 月亮＋光暈
    const moonGlow = ctx.createRadialGradient(w * 0.8, h * 0.18, 4, w * 0.8, h * 0.18, 90);
    moonGlow.addColorStop(0, "rgba(220,232,255,0.55)");
    moonGlow.addColorStop(1, "rgba(220,232,255,0)");
    ctx.fillStyle = moonGlow;
    ctx.fillRect(w * 0.8 - 90, h * 0.18 - 90, 180, 180);
    ctx.fillStyle = "#eef3ff";
    ctx.beginPath();
    ctx.arc(w * 0.8, h * 0.18, 21, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(180,196,230,0.5)";
    ctx.beginPath();
    ctx.arc(w * 0.8 - 7, h * 0.18 + 4, 4.5, 0, Math.PI * 2);
    ctx.arc(w * 0.8 + 8, h * 0.18 - 6, 3.4, 0, Math.PI * 2);
    ctx.fill();
    // 樓宇剪影（兩層）＋著燈窗
    const buildings = (base: number, minH: number, maxH: number, color: string, seed: number) => {
      let x = -10;
      let i = 0;
      while (x < w + 10) {
        const bw = 46 + ((i * 61 + seed) % 70);
        const bh = minH + ((i * 89 + seed * 3) % (maxH - minH));
        ctx.fillStyle = color;
        ctx.fillRect(x, base - bh, bw, bh);
        for (let wy = base - bh + 12; wy < base - 14; wy += 17) {
          for (let wx = x + 7; wx < x + bw - 9; wx += 15) {
            const lit = (wx * 7 + wy * 13 + seed) % 10;
            if (lit < 4) {
              ctx.fillStyle = lit === 0 ? "rgba(170,205,255,0.95)" : "rgba(255,196,110,0.95)";
              ctx.fillRect(wx, wy, 7, 9);
            }
          }
        }
        x += bw + 6 + ((i * 31) % 18);
        i++;
      }
    };
    buildings(h, 120, 300, "#141c3d", 7);
    buildings(h, 70, 210, "#0a0f26", 23);
    // 街燈光點
    for (let i = 0; i < 26; i++) {
      ctx.fillStyle = "rgba(255,180,90,0.9)";
      ctx.beginPath();
      ctx.arc((i * 149) % w, h - 8 - ((i * 41) % 22), 2.6, 0, Math.PI * 2);
      ctx.fill();
    }
  });
  const windowPane = add(
    new THREE.Mesh(
      new THREE.PlaneGeometry(4.5, 2.25),
      new THREE.MeshStandardMaterial({
        map: cityTex,
        emissive: 0xffffff,
        emissiveMap: cityTex,
        emissiveIntensity: 0.85,
        roughness: 0.4,
      }),
    ),
    0,
    1.82,
    -2.7,
    false,
    false,
  );
  windowPane.receiveShadow = false;
  // 窗框＋窗櫺
  const frameMat = std(0x3d2c20, 0.6, 0.15);
  box(4.62, 0.09, 0.07, frameMat, 0, 2.99, -2.66);
  box(4.62, 0.09, 0.1, frameMat, 0, 0.66, -2.65);
  box(0.09, 2.42, 0.07, frameMat, -2.29, 1.82, -2.66);
  box(0.09, 2.42, 0.07, frameMat, 2.29, 1.82, -2.66);
  for (const mx of [-1.13, 0, 1.13]) box(0.05, 2.25, 0.05, frameMat, mx, 1.82, -2.67);
  box(4.5, 0.05, 0.05, frameMat, 0, 1.82, -2.67);
  // 窗簾桿＋褶簾＋薄紗
  const rod = cyl(0.022, 0.022, 5.3, std(0xb08d57, 0.35, 0.8), 0, 3.06, -2.52);
  rod.rotation.z = Math.PI / 2;
  for (const side of [-1, 1]) {
    add(new THREE.Mesh(new THREE.SphereGeometry(0.05, 14, 12), std(0xb08d57, 0.35, 0.8)), side * 2.68, 3.06, -2.52);
    const curtainGeo = new THREE.PlaneGeometry(0.62, 2.62, 28, 1);
    const pos = curtainGeo.attributes.position as THREE.BufferAttribute;
    for (let i = 0; i < pos.count; i++) {
      const px = pos.getX(i);
      pos.setZ(i, Math.sin(px * 34) * 0.045 + Math.sin(px * 13) * 0.02);
    }
    curtainGeo.computeVertexNormals();
    const curtain = add(
      new THREE.Mesh(
        curtainGeo,
        std(0x5b2a3d, 0.98, 0, { side: THREE.DoubleSide }),
      ),
      side * 2.42,
      1.72,
      -2.5,
      true,
    );
    curtain.rotation.y = side * -0.08;
    const sheer = add(
      new THREE.Mesh(
        new THREE.PlaneGeometry(0.5, 2.3),
        std(0xf3e6d4, 0.9, 0, {
          transparent: true,
          opacity: 0.16,
          side: THREE.DoubleSide,
          depthWrite: false,
        }),
      ),
      side * 2.02,
      1.82,
      -2.62,
      false,
      false,
    );
    sheer.renderOrder = 3;
  }

  // --- 床：床架、床褥、被、枕頭、床尾巾、床頭板 ---
  const darkWood = std(0x4a3220, 0.55, 0.1);
  const linen = std(0xf2e8da, 0.95);
  box(2.34, 0.3, 1.78, darkWood, 0, 0.2, -1.62, true);
  box(2.26, 0.24, 1.7, linen, 0, 0.46, -1.62, true);
  const duvetTex = canvasTexture(512, 384, (ctx, w, h) => {
    ctx.fillStyle = "#e9dcc8";
    ctx.fillRect(0, 0, w, h);
    for (let x = 0; x < w; x += 4) {
      const fold = 0.92 + 0.08 * Math.sin(x * 0.11) + 0.04 * Math.sin(x * 0.031 + 2);
      ctx.fillStyle = `rgba(${Math.round(196 * fold)},${Math.round(176 * fold)},${Math.round(148 * fold)},0.55)`;
      ctx.fillRect(x, 0, 4, h);
    }
    ctx.fillStyle = "rgba(150,110,80,0.35)";
    ctx.fillRect(0, h - 26, w, 5);
  });
  const duvet = box(
    2.3,
    0.17,
    1.28,
    new THREE.MeshStandardMaterial({ map: duvetTex, roughness: 0.96 }),
    0,
    0.6,
    -1.38,
    true,
  );
  duvet.rotation.x = 0.015;
  const drape = add(
    new THREE.Mesh(
      new THREE.PlaneGeometry(2.3, 0.52),
      new THREE.MeshStandardMaterial({ map: duvetTex, roughness: 0.96, side: THREE.DoubleSide }),
    ),
    0,
    0.42,
    -0.72,
    true,
  );
  drape.rotation.x = 0.1;
  // 床尾巾
  box(2.32, 0.05, 0.42, std(0x7a2f45, 0.92), 0, 0.7, -0.92, true);
  box(2.32, 0.02, 0.06, std(0xc9a15c, 0.6, 0.4), 0, 0.73, -0.92);
  // 枕頭＋靠墊
  const pillow = (x: number, z: number, mat: THREE.Material, sx: number, tilt: number, roll = 0) => {
    const mesh = add(new THREE.Mesh(new THREE.SphereGeometry(0.5, 20, 14), mat), x, 0.78, z, true);
    mesh.scale.set(sx, 0.3, 0.5);
    mesh.rotation.x = tilt;
    mesh.rotation.z = roll;
    return mesh;
  };
  pillow(-0.56, -2.2, linen, 0.72, -0.55);
  pillow(0.56, -2.2, linen, 0.72, -0.55);
  pillow(-0.34, -1.98, std(0x8c3a54, 0.95), 0.44, -0.3, 0.1);
  pillow(0.34, -1.98, std(0x2e5a5e, 0.95), 0.44, -0.3, -0.1);
  // 床頭板：直條軟包＋黃銅邊
  const headboardMat = std(0x8d7a68, 0.92);
  for (let i = 0; i < 7; i++) {
    const panel = box(0.34, 1.5, 0.1, headboardMat, -1.08 + i * 0.36, 0.95, -2.52, true);
    panel.position.z = -2.52 + (i % 2 === 0 ? 0.012 : -0.012);
  }
  box(2.56, 0.05, 0.12, std(0xb08d57, 0.35, 0.8), 0, 1.73, -2.52);
  box(2.56, 0.06, 0.12, darkWood, 0, 0.18, -2.52);

  // --- 床頭櫃＋燈（兩邊） ---
  const brass = std(0xb08d57, 0.32, 0.85);
  for (const side of [-1, 1]) {
    const tx = side * 1.44;
    box(0.56, 0.46, 0.42, darkWood, tx, 0.33, -2.28, true);
    box(0.5, 0.02, 0.02, brass, tx, 0.44, -2.06);
    add(new THREE.Mesh(new THREE.SphereGeometry(0.022, 12, 10), brass), tx, 0.36, -2.055);
    for (const lx of [-0.22, 0.22]) {
      for (const lz of [-0.15, 0.15]) cyl(0.018, 0.014, 0.12, darkWood, tx + lx, 0.06, -2.28 + lz, 10);
    }
    // 書＋小鬧鐘
    const book = box(0.2, 0.035, 0.15, std(side < 0 ? 0x2e5a5e : 0x7a2f45, 0.85), tx - side * 0.14, 0.58, -2.18, true);
    book.rotation.y = side * 0.3;
    if (side > 0) {
      const clock = box(0.13, 0.07, 0.04, std(0x1c1c22, 0.4, 0.3), tx + 0.16, 0.6, -2.2, true);
      clock.rotation.y = -0.25;
      box(0.1, 0.04, 0.005, std(0x9fd8ff, 0.3, 0, { emissive: 0x5fb4ff, emissiveIntensity: 0.9 }), tx + 0.15, 0.6, -2.175).rotation.y = -0.25;
    }
    // 燈：底座、燈柱、燈罩、燈泡、point light、glow
    cyl(0.09, 0.11, 0.035, brass, tx, 0.58, -2.34);
    cyl(0.016, 0.016, 0.34, brass, tx, 0.76, -2.34, 12);
    const shadeMat = std(0xf7e3c2, 0.9, 0, {
      emissive: 0xff9a3c,
      emissiveIntensity: 0.85,
      side: THREE.DoubleSide,
    });
    lampShades.push(shadeMat);
    const shade = add(
      new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.17, 0.24, 24, 1, true), shadeMat),
      tx,
      1.02,
      -2.34,
      false,
      false,
    );
    shade.receiveShadow = false;
    const bulbMat = std(0xffe6bb, 0.4, 0, {
      emissive: 0xffc478,
      emissiveIntensity: 2.6,
    });
    lampBulbs.push(bulbMat);
    add(new THREE.Mesh(new THREE.SphereGeometry(0.045, 16, 12), bulbMat), tx, 0.97, -2.34, false, false);
    const lamp = new THREE.PointLight(0xffb36b, 0, 7, 2);
    lamp.position.set(tx, 1.02, -2.3);
    group.add(lamp);
    lampLights.push(lamp);
    const glowMat = new THREE.SpriteMaterial({
      map: glowTex,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    lampGlows.push(glowMat);
    const glow = new THREE.Sprite(glowMat);
    glow.scale.set(1.15, 1.15, 1);
    glow.position.set(tx, 1.02, -2.28);
    glow.renderOrder = 6;
    group.add(glow);
    // 牆身壁燈（後牆兩側，細 glow 唔加燈，慳效能）
    const sconceX = side * 2.95;
    box(0.05, 0.22, 0.05, brass, sconceX, 2.05, -2.64);
    const sconceShade = cyl(0.055, 0.075, 0.13, shadeMat, sconceX, 2.2, -2.6, 16);
    sconceShade.castShadow = false;
    const sconceGlowMat = new THREE.SpriteMaterial({
      map: glowTex,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    lampGlows.push(sconceGlowMat);
    const sconceGlow = new THREE.Sprite(sconceGlowMat);
    sconceGlow.scale.set(0.62, 0.62, 1);
    sconceGlow.position.set(sconceX, 2.2, -2.56);
    sconceGlow.renderOrder = 6;
    group.add(sconceGlow);
  }

  // --- 梳化椅（右邊）＋落地燈 ---
  const chairMat = std(0x5e3a52, 0.95);
  const chair = new THREE.Group();
  const chairPart = (w: number, h: number, d: number, x: number, y: number, z: number) => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), chairMat);
    mesh.position.set(x, y, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    chair.add(mesh);
  };
  chairPart(0.72, 0.22, 0.66, 0, 0.38, 0);
  chairPart(0.72, 0.72, 0.18, 0, 0.78, -0.28);
  chairPart(0.16, 0.34, 0.66, -0.36, 0.62, 0);
  chairPart(0.16, 0.34, 0.66, 0.36, 0.62, 0);
  chair.position.set(2.62, 0, -0.75);
  chair.rotation.y = -0.55;
  group.add(chair);
  cyl(0.14, 0.16, 0.04, brass, 3.05, 0.02, -1.55);
  cyl(0.018, 0.018, 1.5, brass, 3.05, 0.79, -1.55, 12);
  const floorShadeMat = std(0xf7e3c2, 0.9, 0, {
    emissive: 0xff9a3c,
    emissiveIntensity: 0.8,
    side: THREE.DoubleSide,
  });
  lampShades.push(floorShadeMat);
  add(
    new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.2, 0.28, 24, 1, true), floorShadeMat),
    3.05,
    1.62,
    -1.55,
    false,
    false,
  );
  const floorGlowMat = new THREE.SpriteMaterial({
    map: glowTex,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  lampGlows.push(floorGlowMat);
  const floorGlow = new THREE.Sprite(floorGlowMat);
  floorGlow.scale.set(1.3, 1.3, 1);
  floorGlow.position.set(3.05, 1.62, -1.5);
  floorGlow.renderOrder = 6;
  group.add(floorGlow);

  // --- 書枱（左邊）＋枱燈細節＋盆栽（左角） ---
  box(0.5, 0.05, 1.25, darkWood, -3.18, 0.74, -0.7, true);
  box(0.44, 0.68, 0.08, darkWood, -3.2, 0.37, -1.24, true);
  box(0.44, 0.68, 0.08, darkWood, -3.2, 0.37, -0.16, true);
  const deskBook = box(0.26, 0.04, 0.34, std(0x8c3a54, 0.85), -3.18, 0.79, -0.55, true);
  deskBook.rotation.y = 0.18;
  cyl(0.05, 0.06, 0.1, std(0xe8e2d6, 0.5), -3.2, 0.82, -0.95, 14);
  // 畫框（右牆）
  const artTex = canvasTexture(256, 320, (ctx, w, h) => {
    const grad = ctx.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, "#2e5a5e");
    grad.addColorStop(0.6, "#7a2f45");
    grad.addColorStop(1, "#c9a15c");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "rgba(255,240,210,0.85)";
    ctx.beginPath();
    ctx.arc(w * 0.68, h * 0.3, 34, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "rgba(20,16,30,0.55)";
    ctx.beginPath();
    ctx.moveTo(0, h);
    ctx.lineTo(w * 0.45, h * 0.45);
    ctx.lineTo(w * 0.75, h);
    ctx.closePath();
    ctx.fill();
  });
  const art = add(
    new THREE.Mesh(
      new THREE.PlaneGeometry(0.72, 0.92),
      new THREE.MeshStandardMaterial({ map: artTex, roughness: 0.85 }),
    ),
    3.52,
    1.85,
    0.65,
    false,
    false,
  );
  art.rotation.y = -Math.PI / 2;
  box(0.04, 1.0, 0.8, std(0xb08d57, 0.4, 0.7), 3.55, 1.85, 0.65);
  // 盆栽
  cyl(0.19, 0.15, 0.36, std(0x8a5a3a, 0.85), -2.95, 0.18, -2.25, 18);
  const leafMat = std(0x2f5d3a, 0.95);
  const leafMat2 = std(0x3d7350, 0.95);
  for (let i = 0; i < 9; i++) {
    const angle = (i / 9) * Math.PI * 2;
    const leaf = add(
      new THREE.Mesh(new THREE.SphereGeometry(0.16, 12, 10), i % 2 ? leafMat : leafMat2),
      -2.95 + Math.cos(angle) * 0.17,
      0.62 + (i % 3) * 0.17,
      -2.25 + Math.sin(angle) * 0.17,
      true,
    );
    leaf.scale.set(1, 1.45, 0.55);
    leaf.rotation.set(Math.sin(angle) * 0.5, angle, Math.cos(angle) * 0.5);
  }
  cyl(0.025, 0.035, 0.5, std(0x4a3220, 0.9), -2.95, 0.55, -2.25, 10);

  return { group, lampLights, lampGlows, lampBulbs, lampShades };
}

export function VrmStage(props: StageProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [progress, setProgress] = useState(0);
  const [errorText, setErrorText] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);

  const live = useRef(props);
  live.current = props;
  const pointer = useRef({ x: 0, y: 0, active: false, at: 0 });
  // Orbit target is what input sets; current eases toward it each frame.
  // Kept in refs so the angle survives model switches and resizes.
  const orbitTarget = useRef({ azimuth: 0, elevation: DEFAULT_ELEVATION, scale: 1 });
  const orbitCurrent = useRef({ azimuth: 0, elevation: DEFAULT_ELEVATION, scale: 1 });
  const framingRef = useRef<(() => void) | null>(null);
  const motionStart = useRef<{ motion: Motion; startedAt: number } | null>(null);
  const lastNonce = useRef(0);

  const urlsKey = props.chunkUrls ? props.chunkUrls.join("|") : "";

  const applyCameraAction = useCallback((action: CameraAction) => {
    const orbit = orbitTarget.current;
    switch (action) {
      case "rotateLeft":
        orbit.azimuth += ROTATE_STEP;
        break;
      case "rotateRight":
        orbit.azimuth -= ROTATE_STEP;
        break;
      case "raise":
        orbit.elevation = clamp(orbit.elevation + TILT_STEP, MIN_ELEVATION, MAX_ELEVATION);
        break;
      case "lower":
        orbit.elevation = clamp(orbit.elevation - TILT_STEP, MIN_ELEVATION, MAX_ELEVATION);
        break;
      case "zoomIn":
        orbit.scale = clamp(orbit.scale * 0.8, MIN_SCALE, MAX_SCALE);
        break;
      case "zoomOut":
        orbit.scale = clamp(orbit.scale * 1.25, MIN_SCALE, MAX_SCALE);
        break;
      case "reset":
        // Nearest full turn, so resetting never spins the long way round.
        orbit.azimuth = Math.round(orbit.azimuth / (Math.PI * 2)) * Math.PI * 2;
        orbit.elevation = DEFAULT_ELEVATION;
        orbit.scale = 1;
        break;
    }
  }, []);

  useEffect(() => {
    framingRef.current?.();
  }, [props.framing, props.pose, props.background]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !live.current.chunkUrls || live.current.chunkUrls.length === 0) return;
    let cancelled = false;
    let raf = 0;
    let vrm: VRM | null = null;

    setStatus("loading");
    setProgress(0);
    setErrorText("");

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    host.appendChild(renderer.domElement);
    renderer.domElement.style.width = "100%";
    renderer.domElement.style.height = "100%";
    renderer.domElement.style.display = "block";
    renderer.domElement.style.touchAction = "none";

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 50);
    camera.position.set(0, 1.35, 1.9);

    // 燈光 rig：三種背景共用同一組燈，animate 每幀向目標顏色／
    // 強度／位置 lerp，切背景嗰陣燈光平滑過渡唔會 snap。
    // hotel：暖 key（落影）＋床頭燈 point＋窗外冷 rim＋cove；
    // stage：原本粉紅／青舞台光；scene：情景圖上柔和中性光。
    const hemi = new THREE.HemisphereLight(0xfff2fa, 0x2a1e4a, 1.15);
    scene.add(hemi);
    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(1.2, 2.4, 2.2);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.left = -2.4;
    key.shadow.camera.right = 2.4;
    key.shadow.camera.top = 2.8;
    key.shadow.camera.bottom = -0.6;
    key.shadow.camera.near = 0.5;
    key.shadow.camera.far = 9;
    key.shadow.bias = -0.0006;
    key.shadow.normalBias = 0.02;
    scene.add(key);
    scene.add(key.target);
    key.target.position.set(0, 0.8, -0.4);
    const rim = new THREE.DirectionalLight(0xff7eb6, 0.9);
    rim.position.set(-1.6, 1.6, -1.4);
    scene.add(rim);
    const fill = new THREE.DirectionalLight(0x5eead4, 0.35);
    fill.position.set(-1.4, 0.8, 2.0);
    scene.add(fill);
    const windowLight = new THREE.PointLight(0x6f9fff, 0, 8, 2);
    windowLight.position.set(0, 2.0, -2.35);
    scene.add(windowLight);
    const coveLight = new THREE.PointLight(0xffb36b, 0, 8, 2);
    coveLight.position.set(0, 2.9, -1.4);
    scene.add(coveLight);

    interface LightRig {
      hemiSky: number;
      hemiGround: number;
      hemi: number;
      keyColor: number;
      key: number;
      keyPos: [number, number, number];
      rimColor: number;
      rim: number;
      rimPos: [number, number, number];
      fillColor: number;
      fill: number;
      lamp: number;
      window: number;
      cove: number;
      exposure: number;
    }
    const LIGHT_RIGS: Record<StageBackground, LightRig> = {
      hotel: {
        hemiSky: 0xffe0bd, hemiGround: 0x332016, hemi: 0.5,
        keyColor: 0xffd9b0, key: 1.45, keyPos: [1.7, 2.7, 2.5],
        rimColor: 0x86b8ff, rim: 1.25, rimPos: [-1.9, 2.1, -2.3],
        fillColor: 0xffc9a3, fill: 0.32,
        lamp: 4.6, window: 2.4, cove: 1.5, exposure: 1.1,
      },
      stage: {
        hemiSky: 0xfff2fa, hemiGround: 0x2a1e4a, hemi: 1.15,
        keyColor: 0xffffff, key: 1.6, keyPos: [1.2, 2.4, 2.2],
        rimColor: 0xff7eb6, rim: 0.9, rimPos: [-1.6, 1.6, -1.4],
        fillColor: 0x5eead4, fill: 0.35,
        lamp: 0, window: 0, cove: 0, exposure: 1.05,
      },
      scene: {
        hemiSky: 0xfff4e8, hemiGround: 0x2a2038, hemi: 1.0,
        keyColor: 0xfff1e0, key: 1.45, keyPos: [1.2, 2.4, 2.2],
        rimColor: 0xffb7d5, rim: 0.7, rimPos: [-1.6, 1.6, -1.4],
        fillColor: 0xffe0c9, fill: 0.3,
        lamp: 0, window: 0, cove: 0, exposure: 1.05,
      },
    };
    const rigColor = new THREE.Color();

    // 原本舞台：地板圓台＋光環＋漂浮粒子（stage 背景先顯示）。
    const stageGroup = new THREE.Group();
    scene.add(stageGroup);
    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(1.05, 48),
      new THREE.MeshStandardMaterial({ color: 0x2e2450, roughness: 0.85, metalness: 0.1 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    stageGroup.add(floor);
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(1.02, 0.012, 10, 80),
      new THREE.MeshBasicMaterial({ color: 0xff7eb6 }),
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.y = 0.012;
    stageGroup.add(ring);
    const particleCount = 140;
    const positions = new Float32Array(particleCount * 3);
    for (let i = 0; i < particleCount; i++) {
      const angle = Math.random() * Math.PI * 2;
      const radius = 0.7 + Math.random() * 1.5;
      positions[i * 3] = Math.cos(angle) * radius;
      positions[i * 3 + 1] = Math.random() * 2.2;
      positions[i * 3 + 2] = Math.sin(angle) * radius - 0.4;
    }
    const particleGeo = new THREE.BufferGeometry();
    particleGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const particles = new THREE.Points(
      particleGeo,
      new THREE.PointsMaterial({ color: 0xffb7d5, size: 0.016, transparent: true, opacity: 0.75, depthWrite: false }),
    );
    stageGroup.add(particles);

    // 酒店房（hotel 背景先顯示）＋角色腳下柔和接觸影（全背景）。
    const hotel = buildHotelRoom();
    scene.add(hotel.group);
    const shadowDiscMat = new THREE.MeshBasicMaterial({
      map: glowTexture(),
      color: 0x000000,
      transparent: true,
      opacity: 0.34,
      depthWrite: false,
    });
    const shadowDisc = new THREE.Mesh(new THREE.PlaneGeometry(1.25, 1.25), shadowDiscMat);
    shadowDisc.rotation.x = -Math.PI / 2;
    shadowDisc.position.set(0, 0.014, 0);
    shadowDisc.renderOrder = 1;
    scene.add(shadowDisc);

    const lookTarget = new THREE.Object3D();
    lookTarget.position.set(0, 1.45, 2.2);
    scene.add(lookTarget);

    // 互動棒：一枝木棒由鏡頭嗰邊伸向角色，棒尖有發光珠，
    // 近身／掂到嗰陣光暈變強，界王一眼知掂唔掂到。group
    // 原點係握手位，棒身向 -Z 伸 0.58m，棒尖喺 -0.58。
    const propGroup = new THREE.Group();
    const shaftMat = new THREE.MeshStandardMaterial({
      color: 0x9a6a44,
      roughness: 0.62,
      metalness: 0.05,
    });
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(0.015, 0.021, 0.58, 20), shaftMat);
    shaft.rotation.x = Math.PI / 2;
    shaft.position.z = -0.29;
    shaft.castShadow = true;
    propGroup.add(shaft);
    const grip = new THREE.Mesh(
      new THREE.CylinderGeometry(0.027, 0.027, 0.17, 20),
      new THREE.MeshStandardMaterial({ color: 0x3b2a4d, roughness: 0.85 }),
    );
    grip.rotation.x = Math.PI / 2;
    grip.position.z = 0.03;
    grip.castShadow = true;
    propGroup.add(grip);
    const goldMat = new THREE.MeshStandardMaterial({
      color: 0xd9a94f,
      roughness: 0.32,
      metalness: 0.85,
    });
    const collar = new THREE.Mesh(new THREE.TorusGeometry(0.024, 0.007, 10, 28), goldMat);
    collar.position.z = -0.07;
    propGroup.add(collar);
    const pommel = new THREE.Mesh(new THREE.SphereGeometry(0.034, 20, 16), goldMat);
    pommel.position.z = 0.13;
    pommel.castShadow = true;
    propGroup.add(pommel);
    const tipMat = new THREE.MeshStandardMaterial({
      color: 0xff9ec7,
      emissive: 0xff5fa8,
      emissiveIntensity: 0.9,
      roughness: 0.35,
    });
    const tipBall = new THREE.Mesh(new THREE.SphereGeometry(0.036, 24, 18), tipMat);
    tipBall.position.z = -0.58;
    propGroup.add(tipBall);
    const tipGlowMat = new THREE.SpriteMaterial({
      map: glowTexture(),
      color: 0xff8fbe,
      transparent: true,
      opacity: 0.4,
      depthWrite: false,
    });
    const tipGlow = new THREE.Sprite(tipGlowMat);
    tipGlow.scale.set(0.24, 0.24, 1);
    tipGlow.position.z = -0.58;
    propGroup.add(tipGlow);
    propGroup.visible = false;
    scene.add(propGroup);
    // 互動棒狀態：位置／角度係拖動目標，每幀平滑跟；速度同
    // 距離驅動角色反應同事件節流。
    const propPos = new THREE.Vector3(0.42, 1.02, 0.84);
    propGroup.position.copy(propPos);
    propGroup.rotation.set(0.12, 0.4, 0);
    const propRot = { x: 0.12, y: 0.4 };
    const propVel = new THREE.Vector3();
    let propShow = 0;
    let propInfluence = 0;
    let propReach = 0;
    let tipPrev = new THREE.Vector3();
    let tipSpeed = 0;
    let tipInit = false;
    let propNear = false;
    let propTouch = false;
    const propEventAt: Record<PropReactionKind, number> = {
      near: -99,
      touch: -99,
      poke: -99,
      fast: -99,
    };
    let propLastEventAt = -99;
    // 掂到／揮快嗰陣短暫蓋過對話情緒表情，之後自動返。
    let propEmotion: Emotion | null = null;
    let propEmotionUntil = 0;
    const propTipWorld = new THREE.Vector3();

    let modelHeight = 1.6;
    // VRM 0.x models face -Z in rig space (rotateVRM0 flips the scene to
    // face the camera), so rig-space X/Z rotations act mirrored versus
    // VRM 1.0: without flipping them, the idle pose raises the arms
    // instead of lowering them. Set from the loaded model's metaVersion.
    let poseFlip = 1;
    let lastWidth = 0;
    let lastHeight = 0;
    let lastFraming = "";
    // Framing sets the orbit centre and base distance; the user's angle
    // and zoom (orbitCurrent) ride on top of it. `base` eases toward
    // `baseGoal` so pose changes glide the camera instead of jumping.
    const base = { targetY: modelHeight * 0.74, distance: modelHeight };
    const baseGoal = { ...base };
    const updateCamera = () => {
      const orbit = orbitCurrent.current;
      const distance = base.distance * orbit.scale;
      const cosElevation = Math.cos(orbit.elevation);
      camera.position.set(
        distance * Math.sin(orbit.azimuth) * cosElevation,
        base.targetY + distance * Math.sin(orbit.elevation),
        distance * Math.cos(orbit.azimuth) * cosElevation,
      );
      camera.lookAt(0, base.targetY, 0);
    };
    const applyFraming = () => {
      const width = host.clientWidth || 1;
      const height = host.clientHeight || 1;
      const framing = live.current.framing;
      if (width === lastWidth && height === lastHeight && framing === lastFraming) return;
      const framingChanged = lastFraming !== "" && framing !== lastFraming;
      lastWidth = width;
      lastHeight = height;
      lastFraming = framing;
      const aspect = width / height;
      camera.aspect = aspect;
      const narrow = aspect < 0.85 ? 1.3 : 1;
      // Low poses need a lower orbit centre or the character drops out
      // of frame: kneeling is near the floor, bent-over is mid-height.
      const pose = live.current.pose;
      // 酒店房拉遠少少，半身都睇到床同燈；情景圖小窗唔拉。
      const roomPull = live.current.background === "hotel" ? 1.4 : 1;
      if (pose === "kneeling") {
        baseGoal.targetY = modelHeight * 0.52;
        baseGoal.distance = modelHeight * (framing === "full" ? 1.7 : 1.15) * narrow * roomPull;
      } else if (framing === "full") {
        baseGoal.targetY = modelHeight * 0.5;
        baseGoal.distance = modelHeight * 1.9 * narrow * roomPull;
      } else if (pose === "standing") {
        baseGoal.targetY = modelHeight * 0.6;
        baseGoal.distance = modelHeight * 1.15 * narrow * roomPull;
      } else {
        baseGoal.targetY = modelHeight * 0.74;
        baseGoal.distance = modelHeight * 1.0 * narrow * roomPull;
      }
      // 半身／全身 is a framing preset: keep the angle, reset the zoom so
      // the preset actually frames what it says. Resizes keep everything.
      if (framingChanged) orbitTarget.current.scale = 1;
      camera.updateProjectionMatrix();
      renderer.setSize(width, height);
      updateCamera();
    };
    framingRef.current = () => {
      lastFraming = "";
      applyFraming();
    };
    applyFraming();
    const resizeObserver = new ResizeObserver(applyFraming);
    resizeObserver.observe(host);

    // Camera input lives only on the stage element (touch-action: none),
    // so dragging/pinching never scrolls the panel or fights the chat
    // inputs below it. One pointer drags to rotate, two pinch to zoom,
    // the wheel zooms, double-click and the overlay button reset.
    const updateGazePointer = (event: PointerEvent) => {
      const rect = host.getBoundingClientRect();
      pointer.current.x = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      pointer.current.y = -(((event.clientY - rect.top) / rect.height) * 2 - 1);
      pointer.current.active = true;
      pointer.current.at = performance.now();
    };
    const activePointers = new Map<number, { x: number; y: number }>();
    let lastPinchDistance = 0;
    let lastMidpoint: { x: number; y: number } | null = null;
    let propDragId: number | null = null;
    const pinchDistance = () => {
      const [a, b] = [...activePointers.values()];
      return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
    };
    const midpoint = () => {
      const [a, b] = [...activePointers.values()];
      return a && b ? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } : null;
    };
    // 撳唔撳中支棒：將握手位同棒尖投影去畫面，手指喺 84px
    // 內就當捉住（手機手指粗，唔使 raycast 中幼棒身）。
    const propGrabbed = (event: PointerEvent) => {
      const rect = host.getBoundingClientRect();
      const project = (point: THREE.Vector3) => {
        const v = point.clone().project(camera);
        return {
          x: rect.left + ((v.x + 1) / 2) * rect.width,
          y: rect.top + ((1 - v.y) / 2) * rect.height,
        };
      };
      const gripScreen = project(propGroup.position);
      const tipScreen = project(propTipWorld);
      return (
        Math.hypot(event.clientX - gripScreen.x, event.clientY - gripScreen.y) < 84 ||
        Math.hypot(event.clientX - tipScreen.x, event.clientY - tipScreen.y) < 84
      );
    };
    // 拖棒：手指射線同「過棒身、面向鏡頭」嘅平面相交，棒跟
    // 住手指喺嗰個深度平面移動；深淺另外用 slider／雙指調。
    const dragPropTo = (event: PointerEvent) => {
      const rect = host.getBoundingClientRect();
      const ndc = new THREE.Vector2(
        ((event.clientX - rect.left) / rect.width) * 2 - 1,
        -(((event.clientY - rect.top) / rect.height) * 2 - 1),
      );
      const raycaster = new THREE.Raycaster();
      raycaster.setFromCamera(ndc, camera);
      const normal = new THREE.Vector3();
      camera.getWorldDirection(normal);
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, propPos);
      const hit = new THREE.Vector3();
      if (!raycaster.ray.intersectPlane(plane, hit)) return;
      propPos.x = clamp(hit.x, -0.92, 0.92);
      propPos.y = clamp(hit.y, 0.1, 1.85);
    };
    const onPointerDown = (event: PointerEvent) => {
      updateGazePointer(event);
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      try {
        host.setPointerCapture(event.pointerId);
      } catch {
        // Capture is best-effort; moves outside the stage just stop.
      }
      if (activePointers.size === 1 && live.current.propOn) {
        // 拖棒模式：成個舞台拖都係拖棒；鏡頭模式：捉中支棒
        // 先拖棒，其餘位置照轉鏡頭，兩邊唔打架。
        if (live.current.propDragMode === "prop" || propGrabbed(event)) {
          propDragId = event.pointerId;
          dragPropTo(event);
        }
      }
      if (activePointers.size === 2) {
        lastPinchDistance = pinchDistance();
        lastMidpoint = midpoint();
        propDragId = null;
      }
      host.style.cursor = "grabbing";
    };
    const onPointerMove = (event: PointerEvent) => {
      updateGazePointer(event);
      const previous = activePointers.get(event.pointerId);
      if (!previous) return;
      const dx = event.clientX - previous.x;
      const dy = event.clientY - previous.y;
      activePointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const orbit = orbitTarget.current;
      // 互動棒開＋拖棒模式：雙指推拉調深淺、雙指拖動轉棒角度。
      if (live.current.propOn && live.current.propDragMode === "prop" && activePointers.size === 2) {
        const distance = pinchDistance();
        if (lastPinchDistance > 0 && distance > 0) {
          live.current.onPropDepthChange?.(
            clamp(live.current.propDepth + (distance - lastPinchDistance) * 0.0022, 0, 1),
          );
        }
        lastPinchDistance = distance;
        const mid = midpoint();
        if (mid && lastMidpoint) {
          propRot.y = clamp(propRot.y + (mid.x - lastMidpoint.x) * 0.008, -1.15, 1.15);
          propRot.x = clamp(propRot.x - (mid.y - lastMidpoint.y) * 0.006, -0.75, 0.75);
        }
        lastMidpoint = mid;
        return;
      }
      if (propDragId === event.pointerId && activePointers.size === 1) {
        dragPropTo(event);
        return;
      }
      if (activePointers.size === 1) {
        orbit.azimuth -= dx * 0.0055;
        orbit.elevation = clamp(
          orbit.elevation + dy * 0.0045,
          MIN_ELEVATION,
          MAX_ELEVATION,
        );
      } else if (activePointers.size === 2) {
        const distance = pinchDistance();
        if (lastPinchDistance > 0 && distance > 0) {
          orbit.scale = clamp(
            orbit.scale * (lastPinchDistance / distance),
            MIN_SCALE,
            MAX_SCALE,
          );
        }
        lastPinchDistance = distance;
      }
    };
    const onPointerEnd = (event: PointerEvent) => {
      activePointers.delete(event.pointerId);
      if (propDragId === event.pointerId) propDragId = null;
      if (activePointers.size < 2) {
        lastPinchDistance = 0;
        lastMidpoint = null;
      }
      if (activePointers.size === 0) host.style.cursor = "";
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      // 拖棒模式滾輪推拉支棒深淺，鏡頭模式照縮放。
      if (live.current.propOn && live.current.propDragMode === "prop") {
        live.current.onPropDepthChange?.(
          clamp(live.current.propDepth - event.deltaY * 0.0009, 0, 1),
        );
        return;
      }
      const orbit = orbitTarget.current;
      orbit.scale = clamp(orbit.scale * Math.exp(event.deltaY * 0.0012), MIN_SCALE, MAX_SCALE);
    };
    const onDoubleClick = () => {
      if (live.current.propOn && live.current.propDragMode === "prop") {
        propPos.set(0.42, 1.02, propPos.z);
        propRot.x = 0.12;
        propRot.y = 0.4;
        return;
      }
      applyCameraAction("reset");
    };
    const onContextMenu = (event: Event) => event.preventDefault();
    const onKeyDown = (event: KeyboardEvent) => {
      const actions: Record<string, CameraAction> = {
        ArrowLeft: "rotateLeft",
        ArrowRight: "rotateRight",
        ArrowUp: "raise",
        ArrowDown: "lower",
        "+": "zoomIn",
        "=": "zoomIn",
        "-": "zoomOut",
        "0": "reset",
      };
      const action = actions[event.key];
      if (!action) return;
      event.preventDefault();
      applyCameraAction(action);
    };
    host.addEventListener("pointerdown", onPointerDown);
    host.addEventListener("pointermove", onPointerMove);
    host.addEventListener("pointerup", onPointerEnd);
    host.addEventListener("pointercancel", onPointerEnd);
    host.addEventListener("wheel", onWheel, { passive: false });
    host.addEventListener("dblclick", onDoubleClick);
    host.addEventListener("contextmenu", onContextMenu);
    host.addEventListener("keydown", onKeyDown);

    const weights = new Map<string, number>();
    const resolvedExpressions = new Map<string, string>();
    const expressionName = (name: string): string => {
      const cached = resolvedExpressions.get(name);
      if (cached) return cached;
      const manager = vrm?.expressionManager;
      const aliases = EXPRESSION_ALIASES[name] ?? [name];
      const found = manager
        ? (aliases.find((alias) => manager.getExpression(alias)) ?? name)
        : name;
      if (manager) resolvedExpressions.set(name, found);
      return found;
    };
    // Smoothed pose values, lerped toward the selected pose each frame.
    const poseNow = clonePose(POSES[live.current.pose]);
    // Smoothed real-time joint delta, lerped toward the brain's current
    // per-sentence target (or zero when no joint pose is active).
    const jointNow = cloneDelta(ZERO_DELTA);
    // 持續活動狀態：幅度平滑入／出、拍子 phase 累積（BPM 變
    // 都唔跳拍）、轉圈角度累積，停嗰陣轉返正面。
    let actAmp = 0;
    let actPhase = 0;
    let actBpm = 112;
    let lastActivity: ActivitySignal | null = null;
    let spinAngle = 0;
    // 低姿勢（跪姿／彎腰）保護：0＝正常，1＝完全低姿勢。
    // 低姿勢嗰陣停 lookAt 眼球追蹤，同縮細對話關節姿勢對
    // 頭／腰嘅 pitch 疊加，唔俾佢再拗低個頭。
    let lowPoseFactor = 0;
    let nextBlinkAt = 1.6;
    let blinkUntil = 0;
    let lastNow = performance.now();
    let elapsed = 0;
    // 自主生命層狀態：自發小動作 sequencer（隨機間隔／左右／
    // 唔重複）、企姿重心目標（幾秒換一次、平滑移過去）、視線
    // 遊走目標、思考／打字幅度平滑入出。全部由 animate 每幀
    // 推進，唔靠任何對話 timer，靜默／等回覆都照行。
    let gesture: { kind: IdleGestureKind; label: string; startedAt: number; seconds: number; side: number } | null =
      null;
    let nextGestureAt = 1.1;
    let lastGestureKind: IdleGestureKind | null = null;
    let lifeLabel = "";
    let stanceSide = 0;
    let stanceTarget = 0;
    let nextStanceAt = 4.5;
    const gazeOffset = { x: 0, y: 0 };
    const gazeGoal = { x: 0, y: 0 };
    let nextGazeAt = 2.2;
    let thinkingAmt = 0;
    let typingAmt = 0;
    // 切返前景／focus：重置時鐘（唔跳幀），即刻排一個小動作
    // 同眨眼，角色唔會凍喺切走嗰陣嘅姿勢等。
    const onResume = () => {
      lastNow = performance.now();
      if (!gesture) nextGestureAt = Math.min(nextGestureAt, elapsed + 0.7);
      nextBlinkAt = Math.min(nextBlinkAt, elapsed + 0.5);
      nextGazeAt = Math.min(nextGazeAt, elapsed + 0.4);
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") onResume();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("focus", onResume);
    window.addEventListener("pageshow", onResume);

    const bone = (name: Parameters<VRM["humanoid"]["getNormalizedBoneNode"]>[0]) =>
      vrm?.humanoid.getNormalizedBoneNode(name) ?? null;

    const animate = () => {
      if (cancelled) return;
      raf = requestAnimationFrame(animate);
      const now = performance.now();
      const rawDelta = Math.max(0, (now - lastNow) / 1000);
      // 動作時鐘跟真實時間行：以前 elapsed 用夾到 0.05 秒嘅
      // delta 累積，幀率一低（大模型＋酒店房影）成個動作就
      // 慢幾倍，睇落就係自己停低等。而家 elapsed 用真實間隔
      // （單幀上限 2.5 秒；切後台有 resume 重置 lastNow，唔會
      // 一返嚟跳走成段），easing 用上限 0.12 秒嘅 delta，
      // 幀率幾低都照真實速度郁，唔慢動作。
      const delta = Math.min(rawDelta, 0.12);
      lastNow = now;
      elapsed += Math.min(rawDelta, 2.5);
      const t = elapsed;
      particles.rotation.y = t * 0.03;
      ring.rotation.z = t * 0.15;

      // 背景切換＋燈光過渡：房間／舞台即時 show/hide，燈光
      // 顏色、強度、位置同曝光平滑 lerp 去目標 rig；床頭燈
      // 有輕微呼吸式閃爍，glow 同燈罩 emissive 跟住郁。
      const background = live.current.background;
      hotel.group.visible = background === "hotel";
      stageGroup.visible = background === "stage";
      shadowDiscMat.opacity = background === "scene" ? 0.22 : 0.34;
      const rig = LIGHT_RIGS[background];
      const lightEase = 1 - Math.exp(-delta * 4.5);
      const lerpNum = (from: number, to: number) => from + (to - from) * lightEase;
      hemi.intensity = lerpNum(hemi.intensity, rig.hemi);
      hemi.color.lerp(rigColor.setHex(rig.hemiSky), lightEase);
      hemi.groundColor.lerp(rigColor.setHex(rig.hemiGround), lightEase);
      key.intensity = lerpNum(key.intensity, rig.key);
      key.color.lerp(rigColor.setHex(rig.keyColor), lightEase);
      key.position.lerp(
        new THREE.Vector3(rig.keyPos[0], rig.keyPos[1], rig.keyPos[2]),
        lightEase,
      );
      rim.intensity = lerpNum(rim.intensity, rig.rim);
      rim.color.lerp(rigColor.setHex(rig.rimColor), lightEase);
      rim.position.lerp(
        new THREE.Vector3(rig.rimPos[0], rig.rimPos[1], rig.rimPos[2]),
        lightEase,
      );
      fill.intensity = lerpNum(fill.intensity, rig.fill);
      fill.color.lerp(rigColor.setHex(rig.fillColor), lightEase);
      windowLight.intensity = lerpNum(windowLight.intensity, rig.window);
      coveLight.intensity = lerpNum(coveLight.intensity, rig.cove);
      renderer.toneMappingExposure = lerpNum(renderer.toneMappingExposure, rig.exposure);
      // 床頭燈閃爍：兩盞唔同步嘅慢呼吸，幅度細到唔會煩。
      hotel.lampLights.forEach((lamp, i) => {
        const flicker =
          1 +
          Math.sin(t * 11 + i * 2.7) * 0.016 +
          Math.sin(t * 5.3 + i * 1.3) * 0.022 +
          Math.sin(t * 23 + i * 5.1) * 0.007;
        lamp.intensity = lerpNum(lamp.intensity, rig.lamp * flicker);
      });
      const glowLevel = rig.lamp > 0 ? 1 : 0;
      hotel.lampGlows.forEach((glow, i) => {
        const base = i < 2 ? 0.52 : 0.38;
        const flicker = 1 + Math.sin(t * 7.1 + i * 1.9) * 0.06;
        glow.opacity = lerpNum(glow.opacity, base * glowLevel * flicker);
      });
      for (const bulb of hotel.lampBulbs) {
        bulb.emissiveIntensity = lerpNum(bulb.emissiveIntensity, glowLevel > 0 ? 2.6 : 0.15);
      }
      for (const shade of hotel.lampShades) {
        shade.emissiveIntensity = lerpNum(shade.emissiveIntensity, glowLevel > 0 ? 0.85 : 0.05);
      }

      // Ease the camera toward the orbit target so drags, pinches and
      // button steps all move smoothly instead of snapping.
      const ease = 1 - Math.exp(-delta * 9);
      const current = orbitCurrent.current;
      const target = orbitTarget.current;
      current.azimuth += (target.azimuth - current.azimuth) * ease;
      current.elevation += (target.elevation - current.elevation) * ease;
      current.scale += (target.scale - current.scale) * ease;
      base.targetY += (baseGoal.targetY - base.targetY) * ease;
      base.distance += (baseGoal.distance - base.distance) * ease;
      updateCamera();

      // 互動棒 transform：開關有縮放入場，深淺 slider／雙指
      // 定握手位 z（0＝離角色遠、1＝推到貼身），拖動定 x/y，
      // 全部平滑跟；移動速度令棒身輕輕傾斜，有手感唔僵硬。
      const propTargetShow = live.current.propOn ? 1 : 0;
      propShow += (propTargetShow - propShow) * (1 - Math.exp(-delta * 7));
      if (Math.abs(propTargetShow - propShow) < 0.01) propShow = propTargetShow;
      propGroup.visible = propShow > 0.02;
      if (propGroup.visible) {
        propPos.z = 1.18 - clamp(live.current.propDepth, 0, 1) * 0.85;
        const follow = 1 - Math.exp(-delta * 14);
        const prevPos = propGroup.position.clone();
        propGroup.position.lerp(
          new THREE.Vector3(propPos.x, propPos.y + Math.sin(t * 1.9) * 0.006, propPos.z),
          follow,
        );
        if (delta > 0) {
          const instVel = propGroup.position.clone().sub(prevPos).divideScalar(delta);
          propVel.lerp(instVel, 1 - Math.exp(-delta * 8));
        }
        const showEase = 1 - Math.pow(1 - propShow, 3);
        const scale = 0.55 + 0.45 * showEase;
        propGroup.scale.set(scale, scale, scale);
        propGroup.rotation.set(
          propRot.x + clamp(propVel.y * 0.1, -0.22, 0.22),
          propRot.y,
          clamp(-propVel.x * 0.14, -0.3, 0.3),
        );
        propGroup.updateMatrixWorld();
        propTipWorld.set(0, 0, -0.58).applyMatrix4(propGroup.matrixWorld);
        if (!tipInit || propShow < 0.1) {
          tipPrev.copy(propTipWorld);
          tipInit = true;
          tipSpeed = 0;
        } else if (delta > 0) {
          const instSpeed = propTipWorld.distanceTo(tipPrev) / delta;
          tipSpeed += (instSpeed - tipSpeed) * (1 - Math.exp(-delta * 9));
          tipPrev.copy(propTipWorld);
        }
      } else {
        tipInit = false;
        tipSpeed = 0;
        propNear = false;
        propTouch = false;
      }

      if (vrm) {
        const signal = live.current.motionSignal;
        if (signal && signal.nonce !== lastNonce.current) {
          lastNonce.current = signal.nonce;
          motionStart.current = { motion: signal.motion, startedAt: t };
        }
        const active = motionStart.current;
        const motionT = active ? t - active.startedAt : -1;
        const motionEnv = active ? envelope(motionT, MOTION_SECONDS[active.motion]) : 0;
        if (active && motionT > MOTION_SECONDS[active.motion]) motionStart.current = null;

        // Glide the smoothed pose toward the selected one.
        const poseTarget = POSES[live.current.pose];
        const poseEase = Math.min(1, delta * 5.5);
        poseNow.hipsY += (poseTarget.hipsY - poseNow.hipsY) * poseEase;
        poseNow.hipsZ += (poseTarget.hipsZ - poseNow.hipsZ) * poseEase;
        for (const name of POSE_BONES) {
          const now = poseNow[name];
          const goal = poseTarget[name];
          for (let i = 0; i < 3; i++) {
            const current = now[i] ?? 0;
            now[i] = current + ((goal[i] ?? 0) - current) * poseEase;
          }
        }
        // Glide the joint delta from the held pose toward the brain's
        // target for the sentence being spoken; exponential ease, no
        // overshoot, so clamped angles never swing through the body
        // on the way. Higher intensity transitions a little faster.
        const jointTarget = live.current.jointPose
          ? deltaFromJointPose(live.current.jointPose)
          : ZERO_DELTA;
        const intensity = clamp(live.current.intensity, 0, 1);
        const jointEase = 1 - Math.exp(-delta * (3.1 + intensity * 2.3));
        jointNow.hipsY += (jointTarget.hipsY - jointNow.hipsY) * jointEase;
        jointNow.hipsX += (jointTarget.hipsX - jointNow.hipsX) * jointEase;
        jointNow.leftWrist += (jointTarget.leftWrist - jointNow.leftWrist) * jointEase;
        jointNow.rightWrist += (jointTarget.rightWrist - jointNow.rightWrist) * jointEase;
        for (const name of POSE_BONES) {
          const goal = jointTarget.bones[name] ?? [0, 0, 0];
          const current = jointNow.bones[name] ?? [0, 0, 0];
          jointNow.bones[name] = [
            current[0] + (goal[0] - current[0]) * jointEase,
            current[1] + (goal[1] - current[1]) * jointEase,
            current[2] + (goal[2] - current[2]) * jointEase,
          ];
        }
        // 持續活動：有活動就幅度升到 intensity、phase 跟 BPM
        // 累積一直 loop；停就幅度收返零（唔 snap）。活動期間
        // held pose 讓路（關節偏移縮細），編舞做主角。
        const activity = live.current.activity;
        if (activity) lastActivity = activity;
        const actTarget = activity ? clamp(activity.intensity, 0.2, 1) : 0;
        actAmp += (actTarget - actAmp) * (1 - Math.exp(-delta * 2.6));
        if (activity) actBpm += (activity.bpm - actBpm) * (1 - Math.exp(-delta * 2));
        if (actAmp > 0.003 && lastActivity) {
          actPhase += delta * (actBpm / 60);
          if (lastActivity.mode === "spin" && activity) {
            spinAngle += delta * (actBpm / 60) * Math.PI * actAmp;
          }
        }
        if (!activity || lastActivity?.mode !== "spin") {
          // 轉返最近嘅正面，唔會停喺背向鏡頭。
          const nearest = Math.round(spinAngle / (Math.PI * 2)) * Math.PI * 2;
          spinAngle += (nearest - spinAngle) * (1 - Math.exp(-delta * 2.2));
          if (Math.abs(nearest - spinAngle) < 0.001) spinAngle = nearest;
        }
        const act: ActivityOffsets =
          actAmp > 0.003 && lastActivity
            ? activityOffsets(lastActivity.mode, actPhase, actAmp)
            : ZERO_OFFSETS;
        const jointScale = 1 - actAmp * 0.72;
        // 低姿勢保護因子平滑跟姿勢走，入／出跪姿都唔會 snap。
        const lowTarget =
          live.current.pose === "kneeling" ? 1 : live.current.pose === "standing" ? 0.7 : 0;
        lowPoseFactor += (lowTarget - lowPoseFactor) * (1 - Math.exp(-delta * 14));
        if (vrm.lookAt) vrm.lookAt.autoUpdate = lowPoseFactor < 0.35;
        // SpringBone 參數唔郁：probe bisect 證實冚面主因係跪姿
        // 鏡頭太遠太低（塊面喺遠距離變黑），唔係頭髮物理；
        // 改近鏡頭之後塊面清楚，頭髮保持自然擺動。
        const applyBone = (name: (typeof POSE_BONES)[number], extra?: Vec3) => {
          const node = bone(name);
          if (!node) return;
          const [x = 0, y = 0, z = 0] = poseNow[name];
          const [jx = 0, jy = 0, jz = 0] = jointNow.bones[name] ?? [];
          const [ax = 0, ay = 0, az = 0] = act.bones[name] ?? [];
          const [ex = 0, ey = 0, ez = 0] = extra ?? [];
          // 低姿勢嗰陣對話姿勢唔可以再拗低頭／腰 pitch 疊加。
          const pitchGuard =
            name === "head" || name === "neck" || name === "spine" || name === "chest"
              ? 1 - lowPoseFactor * 0.75
              : 1;
          node.rotation.set(
            poseFlip * (x + jx * jointScale * pitchGuard + ax + ex),
            y + jy * jointScale + ay + ey + (name === "hips" ? spinAngle : 0),
            poseFlip * (z + jz * jointScale + az + ez),
          );
        };

        // 互動棒反應指標：棒尖同頭／胸／臀最近距離定「近／
        // 掂到」，速度定「篤到／揮得快」。影響力平滑升降，
        // 頭、身、手嘅跟隨疊喺 held pose＋活動上面（活動跳
        // 緊舞嗰陣讓路，唔搶編舞）。事件有冷卻，唔洗版。
        const headNode = bone("head");
        const chestNode = bone("chest");
        const hipsNode2 = bone("hips");
        const headWorld = new THREE.Vector3(0, modelHeight * 0.88, 0);
        const chestWorld = new THREE.Vector3(0, modelHeight * 0.72, 0.04);
        const hipsWorld = new THREE.Vector3(0, modelHeight * 0.52, 0);
        headNode?.getWorldPosition(headWorld);
        chestNode?.getWorldPosition(chestWorld);
        hipsNode2?.getWorldPosition(hipsWorld);
        const propDist = propGroup.visible
          ? Math.min(
              propTipWorld.distanceTo(headWorld),
              propTipWorld.distanceTo(chestWorld),
              propTipWorld.distanceTo(hipsWorld),
            )
          : 99;
        const influenceTarget = propGroup.visible
          ? Math.max(0.38, clamp(1.08 - propDist, 0, 1))
          : 0;
        propInfluence +=
          (influenceTarget - propInfluence) * (1 - Math.exp(-delta * 6));
        const reachTarget = propGroup.visible
          ? clamp((0.78 - propDist) / 0.52, 0, 1)
          : 0;
        propReach += (reachTarget - propReach) * (1 - Math.exp(-delta * 5.5));
        // 棒尖光暈跟距離：越近越光，掂到嗰陣脈衝。
        if (propGroup.visible) {
          const glow = clamp(1 - propDist, 0, 1);
          tipGlowMat.opacity =
            0.32 + glow * 0.45 + (propTouch ? 0.18 + Math.sin(t * 14) * 0.1 : 0);
          tipMat.emissiveIntensity = 0.85 + glow * 1.5;
          const tipScale = 1 + (propTouch ? 0.22 + Math.sin(t * 14) * 0.08 : glow * 0.1);
          tipBall.scale.set(tipScale, tipScale, tipScale);
        }
        if (propGroup.visible && propShow > 0.6) {
          const side: PropEvent["side"] =
            propTipWorld.x > 0.14 ? "left" : propTipWorld.x < -0.14 ? "right" : "center";
          const fire = (kind: PropReactionKind, cooldown: number) => {
            if (t - propEventAt[kind] < cooldown || t - propLastEventAt < 3) return;
            propEventAt[kind] = t;
            propLastEventAt = t;
            if (kind === "touch" || kind === "poke" || kind === "fast") {
              propEmotion = "surprised";
              propEmotionUntil = t + (kind === "fast" ? 1.6 : 2.2);
            } else {
              propEmotion = "happy";
              propEmotionUntil = t + 2.4;
            }
            live.current.onPropEvent?.({
              kind,
              side,
              speed: tipSpeed,
              distance: propDist,
            });
          };
          const wasTouch = propTouch;
          propTouch = propDist < (propTouch ? 0.36 : 0.27);
          propNear = propDist < (propNear ? 0.74 : 0.62);
          if (propTouch && !wasTouch) {
            fire(tipSpeed > 0.78 ? "poke" : "touch", 7);
          } else if (tipSpeed > 1.7 && propDist < 0.98) {
            fire("fast", 8);
          } else if (propNear && !propTouch) {
            fire("near", 9);
          }
        }
        // 頭／身跟隨角度：由頭望向棒尖嘅 yaw/pitch，夾安全
        // 範圍；低姿勢同跳舞嗰陣縮細，唔拗頸唔穿模。
        const propFollow =
          propInfluence * (1 - lowPoseFactor * 0.55) * (1 - actAmp * 0.45);
        const toTip = propTipWorld.clone().sub(headWorld);
        const tipHoriz = Math.max(0.12, Math.hypot(toTip.x, toTip.z));
        const propYaw = clamp(Math.atan2(toTip.x, Math.max(0.05, toTip.z)), -0.62, 0.62) * propFollow;
        const propPitch =
          clamp(Math.atan2(-toTip.y, tipHoriz), -0.46, 0.56) * propFollow;
        const propLean =
          clamp(propTipWorld.x, -0.65, 0.65) * 0.11 * propFollow;
        // 伸手：棒尖嗰邊隻手做主，另一隻輕輕抬起；棒尖高
        // 就舉高啲、低就伸低啲。跳舞嗰陣讓路俾編舞。
        const reachBase = propReach * (1 - actAmp * 0.65) * (1 - lowPoseFactor * 0.4);
        const leftWeight = clamp(0.5 + propTipWorld.x * 1.15, 0.08, 1);
        const rightWeight = clamp(0.5 - propTipWorld.x * 1.15, 0.08, 1);
        const heightFactor = clamp((propTipWorld.y - 0.5) / 0.85, 0.3, 1.15);
        const reachL = reachBase * leftWeight;
        const reachR = reachBase * rightWeight;

        // 自主生命層（永不停）：情緒／intensity 只縮放，幅度
        // 有下限、永遠唔歸零。以前 energy 喺冇 held pose 嗰陣
        // 得 ~0.4、頭郁 ~1°，肉眼等於停低等；而家底層大到
        // 睇得出，再疊自發小動作同思考／打字狀態層。
        const emotionEnergy: Record<Emotion, number> = {
          happy: 1.15,
          surprised: 1.3,
          angry: 1.2,
          sad: 0.62,
          relaxed: 0.78,
          neutral: 0.92,
        };
        const energy = Math.max(
          0.55,
          (0.72 + intensity * 0.75) * emotionEnergy[live.current.emotion],
        );
        const speed = (0.85 + intensity * 0.55) * (live.current.emotion === "sad" ? 0.75 : 1);
        const mt = t * speed;
        // 思考／打字幅度平滑入出；打字嗰陣唔做思考動作。
        thinkingAmt +=
          ((live.current.thinking ? 1 : 0) - thinkingAmt) * (1 - Math.exp(-delta * 3.2));
        typingAmt +=
          ((live.current.typing && !live.current.thinking ? 1 : 0) - typingAmt) *
          (1 - Math.exp(-delta * 3.2));
        // 企姿重心：每 6–11 秒換一個重心邊（左／中／右），
        // 平滑移過去，企喺度都唔會一成不變。
        if (t >= nextStanceAt) {
          const choices = [-1, 0, 1].filter((v) => v !== stanceTarget);
          stanceTarget = choices[Math.floor(Math.random() * choices.length)] ?? 0;
          nextStanceAt = t + 6 + Math.random() * 5;
        }
        stanceSide += (stanceTarget - stanceSide) * (1 - Math.exp(-delta * 0.55));
        // 自發小動作 sequencer：到時就揀一個（唔重複上一個、
        // 左右隨機），做完隔 3.5–7 秒再嚟；思考／打字／講嘢
        // 嗰陣間隔拉長少少但唔停，跳舞嗰陣讓路俾編舞。
        if (!gesture && t >= nextGestureAt) {
          const pool = IDLE_GESTURES.filter((g) => g.kind !== lastGestureKind);
          const pick = pool[Math.floor(Math.random() * pool.length)] ?? IDLE_GESTURES[0]!;
          gesture = {
            kind: pick.kind,
            label: pick.label,
            startedAt: t,
            seconds: pick.seconds * (0.9 + Math.random() * 0.35),
            side: Math.random() < 0.5 ? -1 : 1,
          };
          lastGestureKind = pick.kind;
        }
        let gestureOffsets = emptyLife();
        if (gesture) {
          const u = (t - gesture.startedAt) / gesture.seconds;
          if (u >= 1) {
            gesture = null;
            const busy =
              live.current.speaking || live.current.thinking || live.current.typing;
            nextGestureAt = t + (busy ? 4.5 : 3.2) + Math.random() * 3.4;
          } else {
            // 低姿勢大幅縮細（唔拗頭唔穿模），活動編舞做主角
            // 嗰陣讓路；下限 0.12，永遠仲有少少自己郁。
            const gestureAmp =
              Math.max(0.12, energy * (1 - lowPoseFactor * 0.72) * (1 - actAmp * 0.88)) *
              (live.current.speaking ? 0.55 : 1);
            gestureOffsets = idleGestureOffsets(gesture.kind, u, gesture.side, gestureAmp);
          }
        }
        // 狀態層偏移：思考＝側頭望上、手托下巴、輕敲、腳尖點；
        // 打字＝傾身望住界王、間中輕點頭、手臂向前待命。
        const life = gestureOffsets;
        if (thinkingAmt > 0.01) {
          const a = thinkingAmt * Math.max(0.5, energy) * (1 - lowPoseFactor * 0.6);
          const tap = Math.max(0, Math.sin(t * 7.5)) * 0.09;
          const footTap = Math.max(0, Math.sin(t * 6.2 + 1)) * 0.14;
          addLifeBone(life, "head", [(-0.13 + Math.sin(t * 0.9) * 0.045) * a, 0.3 * a, 0.17 * a]);
          addLifeBone(life, "neck", [-0.05 * a, 0.12 * a, 0.06 * a]);
          addLifeBone(life, "chest", [0.07 * a, 0.1 * a, 0.04 * a]);
          addLifeBone(life, "spine", [0.05 * a, 0.05 * a, 0]);
          addLifeBone(life, "rightUpperArm", [-0.5 * a, 0, -0.3 * a]);
          addLifeBone(life, "rightLowerArm", [(-1.55 + tap) * a, 0, 0.55 * a]);
          addLifeBone(life, "leftUpperArm", [-0.28 * a, 0, 0.22 * a]);
          addLifeBone(life, "leftLowerArm", [-0.85 * a, 0, -0.6 * a]);
          addLifeBone(life, "rightUpperLeg", [-0.06 * a, 0, -0.03 * a]);
          addLifeBone(life, "rightLowerLeg", [footTap * a, 0, 0]);
          addLifeBone(life, "rightFoot", [footTap * 0.7 * a, 0, 0]);
          life.hipsX += Math.sin(t * 0.8) * 0.014 * a;
          life.hipsY += Math.sin(t * 1.6) * 0.004 * a;
        }
        if (typingAmt > 0.01) {
          const a = typingAmt * Math.max(0.5, energy) * (1 - lowPoseFactor * 0.6);
          const attentiveNod = Math.pow(Math.max(0, Math.sin(t * 1.15)), 6) * 0.09;
          addLifeBone(life, "head", [(0.17 + attentiveNod + Math.sin(t * 1.3) * 0.03) * a, Math.sin(t * 0.6) * 0.07 * a, Math.sin(t * 0.8 + 1) * 0.045 * a]);
          addLifeBone(life, "neck", [0.07 * a, 0, 0]);
          addLifeBone(life, "chest", [0.11 * a, Math.sin(t * 0.5) * 0.04 * a, 0]);
          addLifeBone(life, "spine", [0.08 * a, 0, Math.sin(t * 0.45) * 0.03 * a]);
          addLifeBone(life, "leftUpperArm", [-0.34 * a, 0, 0.16 * a]);
          addLifeBone(life, "rightUpperArm", [-0.34 * a, 0, -0.16 * a]);
          addLifeBone(life, "leftLowerArm", [(-0.55 + Math.sin(t * 2.1) * 0.06) * a, 0, -0.3 * a]);
          addLifeBone(life, "rightLowerArm", [(-0.55 + Math.sin(t * 2.1 + 2.4) * 0.06) * a, 0, 0.3 * a]);
          life.hipsZ += 0.022 * a;
          life.hipsX += Math.sin(t * 0.55) * 0.012 * a;
        }
        // 企姿重心疊入生命層（跳舞／低姿勢嗰陣縮細）。
        const stanceAmp = (1 - actAmp * 0.8) * (1 - lowPoseFactor * 0.7);
        life.hipsX += stanceSide * 0.03 * stanceAmp;
        addLifeBone(life, "hips", [0, stanceSide * 0.07 * stanceAmp, stanceSide * 0.055 * stanceAmp]);
        addLifeBone(life, "spine", [0, -stanceSide * 0.04 * stanceAmp, -stanceSide * 0.04 * stanceAmp]);
        addLifeBone(life, "leftUpperLeg", [Math.max(0, -stanceSide) * 0.09 * stanceAmp, 0, 0.02 * stanceAmp]);
        addLifeBone(life, "rightUpperLeg", [Math.max(0, stanceSide) * 0.09 * stanceAmp, 0, -0.02 * stanceAmp]);
        addLifeBone(life, "leftLowerLeg", [Math.max(0, -stanceSide) * 0.13 * stanceAmp, 0, 0]);
        addLifeBone(life, "rightLowerLeg", [Math.max(0, stanceSide) * 0.13 * stanceAmp, 0, 0]);
        const lifeBone = (name: (typeof POSE_BONES)[number]): Vec3 =>
          life.bones[name] ?? [0, 0, 0];
        // 舞台標籤：俾界王知佢而家自己做緊乜（只喺變嗰陣通知）。
        const nextLifeLabel = live.current.thinking
          ? "諗緊點答"
          : live.current.typing
            ? "望住你打字"
            : gesture
              ? gesture.label
              : "自己郁緊";
        if (nextLifeLabel !== lifeLabel) {
          lifeLabel = nextLifeLabel;
          live.current.onLifeLabel?.(nextLifeLabel);
        }
        const breathe = Math.sin(mt * 1.7) * 0.02 * (0.7 + energy * 0.5);
        // 重心轉移：臀部左右移（±3cm 級）＋升降，腰跟住側。
        const weightShift =
          (Math.sin(mt * 0.42) + Math.sin(mt * 0.17 + 1.7) * 0.65) *
          0.02 *
          energy *
          (1 - actAmp * 0.6);
        const weightBob = Math.sin(mt * 0.84 + 0.8) * 0.006 * energy;
        // Held poses keep a little life: the kneeling and bent-over
        // poses sway gently at the hips.
        const poseBob =
          live.current.pose === "kneeling" || live.current.pose === "standing"
            ? Math.sin(t * 2.2) * 0.008
            : 0;
        const hips = bone("hips");
        if (hips) {
          hips.position.y =
            hips.userData.baseY +
            poseNow.hipsY +
            jointNow.hipsY * jointScale +
            act.hipsY +
            life.hipsY +
            poseBob +
            weightBob +
            Math.sin(mt * 1.7) * 0.007;
          hips.position.x =
            (hips.userData.baseX ?? 0) +
            poseFlip * (jointNow.hipsX * jointScale + weightShift + life.hipsX + act.hipsX);
          hips.position.z =
            (hips.userData.baseZ ?? 0) + poseFlip * (poseNow.hipsZ + life.hipsZ);
        }
        const lifeHips = lifeBone("hips");
        applyBone("hips", [
          lifeHips[0],
          lifeHips[1] + Math.sin(mt * 0.5) * 0.035 * energy,
          lifeHips[2] + Math.sin(mt * 0.42) * 0.032 * energy,
        ]);

        const bowAmount = active?.motion === "bow" ? motionEnv * 0.5 : 0;
        const lifeSpine = lifeBone("spine");
        applyBone("spine", [
          lifeSpine[0] + breathe + bowAmount * 0.55 + propPitch * 0.16,
          lifeSpine[1] + Math.sin(mt * 0.62) * 0.042 * energy + propYaw * 0.18,
          lifeSpine[2] + Math.sin(mt * 0.42 + 0.4) * 0.034 * energy - propLean * 0.6,
        ]);
        const lifeChest = lifeBone("chest");
        applyBone("chest", [
          lifeChest[0] + breathe * 1.5 + bowAmount * 0.45 + propPitch * 0.22,
          lifeChest[1] + Math.sin(mt * 0.53 + 2.1) * 0.034 * energy + propYaw * 0.3,
          lifeChest[2] + Math.sin(mt * 0.9) * 0.028 * energy - propLean,
        ]);
        // 膊頭跟呼吸／生命層上下郁，唔會成排定死。
        const shoulderLift = Math.sin(mt * 1.7) * 0.045 * energy;
        const leftShoulder = bone("leftShoulder");
        if (leftShoulder)
          leftShoulder.rotation.set(poseFlip * shoulderLift, 0, poseFlip * (0.03 * energy + lifeChest[2] * 0.5));
        const rightShoulder = bone("rightShoulder");
        if (rightShoulder)
          rightShoulder.rotation.set(
            poseFlip * Math.sin(mt * 1.7 + 0.35) * 0.045 * energy,
            0,
            poseFlip * (-0.03 * energy + lifeChest[2] * 0.5),
          );

        const nodAmount =
          active?.motion === "nod" ? Math.sin(motionT * 9) * 0.16 * motionEnv : 0;
        const happyTilt = live.current.emotion === "happy" ? 0.07 : 0;
        // 講嘢強調拍子：跟住說話節奏嘅細點頭＋前臂拍，頻率同
        // 幅度跟 intensity；唔講嘢就冇，淨返微動作。
        const beatFreq = 2.1 + intensity * 2.4;
        const beat = live.current.speaking
          ? Math.pow(Math.max(0, Math.sin(t * beatFreq * Math.PI)), 3) *
            energy *
            (1 - actAmp * 0.55)
          : 0;
        const lifeNeck = lifeBone("neck");
        applyBone("neck", [
          lifeNeck[0] + Math.sin(mt * 1.1) * 0.02 * energy + propPitch * 0.38,
          lifeNeck[1] + Math.sin(mt * 0.58) * 0.035 * energy + propYaw * 0.38,
          lifeNeck[2] + propLean * 0.4,
        ]);
        const lifeHead = lifeBone("head");
        applyBone("head", [
          lifeHead[0] +
            Math.sin(mt * 0.95) * 0.055 * energy +
            Math.sin(mt * 2.3 + 1.2) * 0.016 * energy +
            nodAmount +
            bowAmount * 0.25 +
            beat * 0.022 +
            propPitch * 0.62,
          lifeHead[1] +
            Math.sin(mt * 0.52) * 0.1 * energy +
            Math.sin(mt * 0.21 + 3.0) * 0.06 * energy +
            propYaw * 0.62,
          lifeHead[2] + Math.sin(mt * 0.72) * 0.05 * energy + happyTilt + propLean * 0.7,
        ]);

        const sway = Math.sin(mt * 1.7) * 0.06 * energy;
        const armMicroL = Math.sin(mt * 0.91 + 0.5) * 0.05 * energy;
        const armMicroR = Math.sin(mt * 0.86 + 2.4) * 0.05 * energy;
        // 講緊嘢嗰陣前臂輕輕跟住節奏郁，唔好成個姿勢定死。
        const talkBob = live.current.speaking ? Math.sin(t * 5.2) * 0.03 * energy : 0;
        // 伸手去掂支棒：上臂向前舉、前臂屈起、手腕迎向棒尖。
        const lifeLUA = lifeBone("leftUpperArm");
        const lifeLLA = lifeBone("leftLowerArm");
        const lifeRUA = lifeBone("rightUpperArm");
        const lifeRLA = lifeBone("rightLowerArm");
        applyBone("leftUpperArm", [
          lifeLUA[0] + armMicroL - reachL * 1.02 * heightFactor,
          lifeLUA[1],
          lifeLUA[2] + sway + reachL * 0.3,
        ]);
        applyBone("leftLowerArm", [
          lifeLLA[0] + talkBob + beat * 0.05 - reachL * 0.52,
          lifeLLA[1],
          lifeLLA[2] + armMicroL * 0.6 - reachL * 0.22,
        ]);
        if (active?.motion === "wave" && motionEnv > 0) {
          // Wave blends the right arm out of whatever pose is held,
          // including the current real-time joint delta.
          const raise = motionEnv;
          const blend = (from: Vec3, to: Vec3): Vec3 => [
            from[0] + (to[0] - from[0]) * raise,
            from[1] + (to[1] - from[1]) * raise,
            from[2] + (to[2] - from[2]) * raise,
          ];
          const addDelta = (base: Vec3, name: (typeof POSE_BONES)[number]): Vec3 => {
            const [jx = 0, jy = 0, jz = 0] = jointNow.bones[name] ?? [];
            const [ax = 0, ay = 0, az = 0] = act.bones[name] ?? [];
            return [
              base[0] + jx * jointScale + ax,
              base[1] + jy * jointScale + ay,
              base[2] + jz * jointScale + az,
            ];
          };
          const upper = blend(addDelta(poseNow.rightUpperArm, "rightUpperArm"), [0, 0, -1.45]);
          const lower = blend(addDelta(poseNow.rightLowerArm, "rightLowerArm"), [
            0,
            0,
            Math.sin(motionT * 11) * 0.45 - 0.15,
          ]);
          const rightUpper = bone("rightUpperArm");
          const rightLower = bone("rightLowerArm");
          if (rightUpper)
            rightUpper.rotation.set(poseFlip * upper[0], upper[1], poseFlip * upper[2]);
          if (rightLower)
            rightLower.rotation.set(poseFlip * lower[0], lower[1], poseFlip * lower[2]);
        } else {
          applyBone("rightUpperArm", [
            lifeRUA[0] + armMicroR - reachR * 1.02 * heightFactor,
            lifeRUA[1],
            lifeRUA[2] - sway - reachR * 0.3,
          ]);
          applyBone("rightLowerArm", [
            lifeRLA[0] - talkBob - beat * 0.04 - reachR * 0.52,
            lifeRLA[1],
            lifeRLA[2] - armMicroR * 0.6 + reachR * 0.22,
          ]);
        }
        const leftHand = bone("leftHand");
        if (leftHand)
          leftHand.rotation.set(
            poseFlip *
              (jointNow.leftWrist +
                Math.sin(mt * 1.23 + 0.9) * 0.07 * energy -
                reachL * 0.34),
            Math.sin(mt * 0.97 + 0.4) * 0.05 * energy,
            poseFlip * Math.sin(mt * 1.41 + 1.8) * 0.05 * energy,
          );
        const rightHand = bone("rightHand");
        if (rightHand)
          rightHand.rotation.set(
            poseFlip *
              (jointNow.rightWrist +
                Math.sin(mt * 1.17 + 2.8) * 0.07 * energy -
                reachR * 0.34),
            Math.sin(mt * 1.03 + 2.2) * 0.05 * energy,
            poseFlip * Math.sin(mt * 1.33 + 0.6) * 0.05 * energy,
          );
        applyBone("leftUpperLeg", lifeBone("leftUpperLeg"));
        applyBone("rightUpperLeg", lifeBone("rightUpperLeg"));
        applyBone("leftLowerLeg", lifeBone("leftLowerLeg"));
        applyBone("rightLowerLeg", lifeBone("rightLowerLeg"));
        applyBone("leftFoot", lifeBone("leftFoot"));
        applyBone("rightFoot", lifeBone("rightFoot"));

        // Expressions: lerp toward the current emotion, plus blink and lip-sync.
        // 互動棒反應（掂到／揮快）短暫蓋過對話情緒，之後自動返。
        const effectiveEmotion =
          propEmotion && t < propEmotionUntil ? propEmotion : live.current.emotion;
        const manager = vrm.expressionManager;
        if (manager) {
          for (const name of EMOTIONS) {
            const target = name === effectiveEmotion && name !== "neutral" ? 0.85 : 0;
            const current = weights.get(name) ?? 0;
            const next = current + (target - current) * Math.min(1, delta * 7);
            weights.set(name, next);
            manager.setValue(expressionName(name), next);
          }
          if (t >= nextBlinkAt) {
            blinkUntil = t + 0.13;
            // 情緒越強眨得越密少少，放鬆／傷心就疏啲；間中
            // 連眨兩吓，似真人唔機械。
            nextBlinkAt =
              t +
              (Math.random() < 0.18
                ? 0.32
                : 2.2 - intensity * 0.9 + Math.random() * 2.2);
          }
          const blinkTarget = t < blinkUntil ? 1 : 0;
          const blinkCurrent = weights.get("blink") ?? 0;
          const blinkNext = blinkCurrent + (blinkTarget - blinkCurrent) * Math.min(1, delta * 26);
          weights.set("blink", blinkNext);
          manager.setValue(expressionName("blink"), blinkNext);

          const aaTarget = live.current.speaking
            ? Math.max(0, 0.32 + Math.sin(t * 17) * 0.22 + Math.sin(t * 29) * 0.12)
            : 0;
          const aaCurrent = weights.get("aa") ?? 0;
          const aaNext = aaCurrent + (aaTarget - aaCurrent) * Math.min(1, delta * 18);
          weights.set("aa", aaNext);
          manager.setValue(expressionName("aa"), aaNext);
        }

        // Gaze: 互動棒開嗰陣眼球鎖定棒尖；思考望上側、打字
        // 望落界王嗰邊；其餘時間視線自己遊走再返嚟望住界王
        // （每 1.8–4 秒換一個落點，近半返中間），唔會死盯。
        if (t >= nextGazeAt) {
          if (Math.random() < 0.45) {
            gazeGoal.x = (Math.random() - 0.5) * 0.22;
            gazeGoal.y = (Math.random() - 0.5) * 0.14;
          } else {
            gazeGoal.x = (Math.random() - 0.5) * 1.15;
            gazeGoal.y = (Math.random() - 0.35) * 0.55;
          }
          nextGazeAt = t + 1.8 + Math.random() * 2.2;
        }
        const gazeEase = 1 - Math.exp(-delta * 5.5);
        gazeOffset.x += (gazeGoal.x - gazeOffset.x) * gazeEase;
        gazeOffset.y += (gazeGoal.y - gazeOffset.y) * gazeEase;
        const pointerFresh =
          pointer.current.active && performance.now() - pointer.current.at < 7000;
        const desired = new THREE.Vector3();
        if (propGroup.visible && propInfluence > 0.05) {
          desired.copy(propTipWorld);
        } else if (thinkingAmt > 0.35) {
          desired.set(0.62, modelHeight * 1.02, 2.2);
        } else if (typingAmt > 0.35) {
          desired.set(Math.sin(t * 0.6) * 0.12, modelHeight * 0.52, 2.2);
        } else if (live.current.lookMode === "camera" || !pointerFresh) {
          desired.copy(camera.position);
          desired.x += gazeOffset.x;
          desired.y += gazeOffset.y;
        } else {
          desired.set(
            pointer.current.x * 0.9 + gazeOffset.x * 0.3,
            modelHeight * 0.82 + pointer.current.y * 0.45 + gazeOffset.y * 0.3,
            2.2,
          );
        }
        lookTarget.position.lerp(desired, Math.min(1, delta * (propGroup.visible ? 9 : 6)));

        // SpringBone 物理用夾細嘅步長，低幀率唔會爆頭髮。
        vrm.update(Math.min(delta, 0.05));
      }
      renderer.render(scene, camera);
    };
    animate();

    void (async () => {
      try {
        const urls = live.current.chunkUrls ?? [];
        const parts: ArrayBuffer[] = [];
        for (const url of urls) {
          const res = await fetch(url);
          if (!res.ok) throw new Error(`模型下載失敗（${res.status}）`);
          const buf = await res.arrayBuffer();
          parts.push(buf);
          if (!cancelled) setProgress(Math.round((parts.length / urls.length) * 80));
        }
        if (cancelled) return;
        const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const part of parts) {
          merged.set(new Uint8Array(part), offset);
          offset += part.byteLength;
        }
        setProgress(88);
        const loader = new GLTFLoader();
        loader.register((parser) => new VRMLoaderPlugin(parser));
        const gltf = await loader.parseAsync(merged.buffer as ArrayBuffer, "");
        if (cancelled) return;
        const loaded = gltf.userData.vrm as VRM | undefined;
        if (!loaded) throw new Error("呢個檔案唔係有效嘅 VRM 模型。");
        VRMUtils.removeUnnecessaryVertices(gltf.scene);
        VRMUtils.combineSkeletons(gltf.scene);
        VRMUtils.rotateVRM0(loaded);
        poseFlip = loaded.meta.metaVersion === "0" ? -1 : 1;
        vrm = loaded;
        const hipsNode = vrm.humanoid.getNormalizedBoneNode("hips");
        if (hipsNode) {
          hipsNode.userData.baseX = hipsNode.position.x;
          hipsNode.userData.baseY = hipsNode.position.y;
          hipsNode.userData.baseZ = hipsNode.position.z;
        }
        const box = new THREE.Box3().setFromObject(vrm.scene);
        modelHeight = Math.max(1.1, box.max.y - box.min.y);
        vrm.scene.position.y = -box.min.y;
        if (vrm.lookAt) {
          vrm.lookAt.target = lookTarget;
          vrm.lookAt.autoUpdate = true;
        }
        // 唔好將頭髮材質改雙面，亦唔郁 SpringBone 參數：
        // probe bisect 證實冚面主因係跪姿鏡頭太遠太低。
        vrm.scene.traverse((node) => {
          if ((node as THREE.Mesh).isMesh) {
            (node as THREE.Mesh).castShadow = true;
          }
        });
        scene.add(vrm.scene);
        framingRef.current?.();
        setProgress(100);
        setStatus("ready");
        live.current.onLoaded();
      } catch (error) {
        if (cancelled) return;
        setStatus("error");
        setErrorText(error instanceof Error ? error.message : "模型載入失敗，請再試一次。");
      }
    })();

    return () => {
      cancelled = true;
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("focus", onResume);
      window.removeEventListener("pageshow", onResume);
      framingRef.current = null;
      resizeObserver.disconnect();
      host.removeEventListener("pointerdown", onPointerDown);
      host.removeEventListener("pointermove", onPointerMove);
      host.removeEventListener("pointerup", onPointerEnd);
      host.removeEventListener("pointercancel", onPointerEnd);
      host.removeEventListener("wheel", onWheel);
      host.removeEventListener("dblclick", onDoubleClick);
      host.removeEventListener("contextmenu", onContextMenu);
      host.removeEventListener("keydown", onKeyDown);
      if (vrm) {
        scene.remove(vrm.scene);
        VRMUtils.deepDispose(vrm.scene);
      }
      scene.traverse((node) => {
        const mesh = node as THREE.Mesh;
        if (mesh.geometry) mesh.geometry.dispose();
        const material = mesh.material as THREE.Material | THREE.Material[] | undefined;
        if (Array.isArray(material)) {
          for (const entry of material) entry.dispose();
        } else if (material) {
          const withMap = material as THREE.MeshStandardMaterial;
          withMap.map?.dispose();
          withMap.emissiveMap?.dispose();
          material.dispose();
        }
      });
      renderer.dispose();
      renderer.domElement.remove();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [urlsKey, retryNonce]);

  return (
    <div className="absolute inset-0">
      <div
        ref={hostRef}
        className="absolute inset-0 cursor-grab touch-none select-none outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]"
        tabIndex={0}
        aria-label={
          props.propOn
            ? props.propDragMode === "prop"
              ? "VRM 3D 舞台：拖動支互動棒同角色玩，雙指推拉調深淺、雙指拖動轉棒角度"
              : "VRM 3D 舞台：拖動旋轉鏡頭，捉住支互動棒可以拖嚟同角色玩"
            : "VRM 3D 舞台：拖動旋轉鏡頭，雙指或滾輪縮放，方向鍵調角度，0 重置"
        }
      />
      {status === "loading" && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/25">
          <p className="text-sm text-[var(--dim)]">載入模型中… {progress}%</p>
          <div className="h-1.5 w-44 overflow-hidden rounded-full bg-white/15">
            <div
              className="h-full rounded-full bg-[var(--accent)] transition-all"
              style={{ width: `${progress}%` }}
            />
          </div>
        </div>
      )}
      {status === "error" && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/35 px-6 text-center">
          <p className="text-sm text-[var(--text)]">{errorText}</p>
          <button
            type="button"
            onClick={() => setRetryNonce((n) => n + 1)}
            className="rounded-full bg-[var(--accent)] px-5 py-2 text-sm font-semibold text-[var(--on-accent)]"
          >
            再試一次
          </button>
        </div>
      )}
      {status === "idle" && (
        <div className="absolute inset-0 flex items-center justify-center">
          <p className="text-sm text-[var(--dim)]">準備舞台中…</p>
        </div>
      )}
      <div
        className={
          props.compact
            ? "absolute right-2 top-2 z-10 grid grid-cols-2 gap-1"
            : "absolute right-3 top-1/2 z-10 flex -translate-y-1/2 flex-col gap-1.5"
        }
        role="group"
        aria-label="鏡頭控制"
      >
        {CAMERA_BUTTONS.map((button) => (
          <button
            key={button.action}
            type="button"
            aria-label={button.label}
            title={button.label}
            onClick={() => applyCameraAction(button.action)}
            className={`flex items-center justify-center rounded-full bg-black/45 text-white/90 backdrop-blur transition-colors hover:bg-black/65 active:bg-[var(--accent)] active:text-[var(--on-accent)] ${props.compact ? "h-8 w-8" : "h-9 w-9"}`}
          >
            <svg
              viewBox="0 0 24 24"
              className="h-[18px] w-[18px]"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              {button.paths.map((d) => (
                <path key={d} d={d} />
              ))}
            </svg>
          </button>
        ))}
      </div>
      {!props.compact && (
        <p className="pointer-events-none absolute bottom-3 left-3 z-10 rounded-full bg-black/35 px-2.5 py-1 text-[11px] text-white/85 backdrop-blur">
          {props.propOn
            ? props.propDragMode === "prop"
              ? "拖支棒同佢玩 · 雙指推拉深淺"
              : "拖動轉鏡頭 · 捉住支棒可以拖"
            : "拖動旋轉 · 雙指／滾輪縮放"}
        </p>
      )}
      <button
        type="button"
        aria-label="重置鏡頭"
        onClick={() => applyCameraAction("reset")}
        className="absolute bottom-3 right-3 z-10 rounded-full bg-black/50 px-3.5 py-1.5 text-xs font-semibold text-white/95 backdrop-blur transition-colors hover:bg-black/70 active:bg-[var(--accent)] active:text-[var(--on-accent)]"
      >
        重置鏡頭
      </button>
    </div>
  );
}
