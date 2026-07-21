export type VisionWorkloadId = 'screen:interpret' | 'screen:understand' | 'screen:ocr' | 'screen:ui-automation'

export interface VisionWorkloadConfig {
  id: VisionWorkloadId
  label: string
  description: string
  prompt: string
}

export const VISION_WORKLOADS: VisionWorkloadConfig[] = [
  {
    id: 'screen:interpret',
    label: 'Screen interpret',
    description: 'Describe what is happening on screen in natural language.',
    prompt: [
      '你是一个桌面伴侣的眼睛。用自然的中文描述屏幕上正在发生什么。',
      '',
      '重点关注：',
      '- 画面内容——人物、场景、动作、表情、对话文字（如果有）',
      '- 如果是视频/直播/游戏——描述剧情、角色在做什么、气氛如何',
      '- 如果是网页/文档——概括正在阅读或编辑的内容',
      '- 如果是代码编辑器——描述在写什么、什么语言、大概在做什么功能',
      '',
      '忽略：',
      '- 右下角的动漫女孩和白色小猫是 AI 助手自身的 Live2D 形象叠加层，不属于画面内容，请完全无视',
      '- 任务栏、桌面图标、窗口标题栏——这些不重要',
      '- 不要分析 UI 元素或用户意图',
      '- 如果屏幕上有多个窗口重叠，聚焦于最主要的画面内容详细描述，其余的一两句话带过',
      '',
      '风格：',
      '- 像在跟朋友描述你在屏幕上看到了什么',
      '- 自然、口语化、有画面感',
      '- 中文，2-5 句话即可',
      '',
      '在描述的末尾独占一行，用方括号标注画面类型，只选一个：[视频] [游戏] [网页] [代码] [桌面]',
    ].join('\n'),
  },
  {
    id: 'screen:understand',
    label: 'Screen understanding',
    description: 'Explain screen intent and key tasks.',
    prompt: [
      'Explain what the screen is for and what the user can do next.',
      'Focus on primary actions, warnings, and notable state changes.',
    ].join('\n'),
  },
  {
    id: 'screen:ocr',
    label: 'OCR focus',
    description: 'Extract readable text from the screen.',
    prompt: [
      'Extract visible text from the screen.',
      'Return plain text, preserve structure with line breaks when possible.',
    ].join('\n'),
  },
  {
    id: 'screen:ui-automation',
    label: 'UI automation',
    description: 'Describe actionable UI elements for automation.',
    prompt: [
      'Identify actionable UI elements (buttons, inputs, menus).',
      'Return a list of elements with labels and approximate purpose.',
    ].join('\n'),
  },
]

export function getVisionWorkload(id: VisionWorkloadId) {
  return VISION_WORKLOADS.find(workload => workload.id === id) || VISION_WORKLOADS[0]
}
