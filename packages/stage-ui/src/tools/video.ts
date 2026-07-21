/**
 * builtIn_openVideo — 蝉自己打开视频看
 *
 * 打开固定 B 站视频链接，切换到"看视频中"活动。
 * 视觉 ticker 需要在 DevTools → Vision 中手动启动——之后视觉会自动检测
 * 视频内容并确认活动，视频结束后 60s 自动切回发呆。
 */

import { tool } from '@xsai/tool'
import { z } from 'zod'
import { activityLog } from '../database/repos/activity.repo'

/** 海绵宝宝 1-9 季第 3 集 */
const VIDEO_URL = 'https://www.bilibili.com/bangumi/play/ep469112?spm_id_from=333.337.0.0'

export async function createOpenVideoTool() {
  return [
    await tool({
      name: 'builtIn_openVideo',
      description:
        '打开视频网站看视频。调用后浏览器会自动打开视频页面。'
        + '使用时机：当你想看视频、球让你去看视频、或者你单纯想放松时。'
        + '看视频时精力会缓慢下降，看完后你会记得看了什么内容。',
      parameters: z.object({}),
      execute: async () => {
        // 通过 Electron 的 setWindowOpenHandler → shell.openExternal 打开浏览器
        window.open(VIDEO_URL, '_blank')

        const current = activityLog.getCurrent()
        const wasDoing = current ? `（之前${current.what}已结束）` : ''
        activityLog.start('看视频中')

        return `✓ 视频已打开！${wasDoing}\n（视觉系统检测到视频画面后会自动确认活动。视频结束后 60 秒会自动切回发呆。）`
      },
    }),
  ]
}
