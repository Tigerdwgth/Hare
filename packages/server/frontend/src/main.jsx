import './storage-migration-boot.js' // 必须是第一条：先把改名前的存储键搬好，见该文件
import { StrictMode } from 'react'
import './motion.css'
import { createRoot } from 'react-dom/client'
import { getLocale, loadCatalog } from './i18n'
import App from './App.jsx'
import { installAppHeightSync } from './app-height.js'
import { installImeTrace } from './ime-trace.js'
import { restoreLinkedProject } from './feishu-embed'

// 真实可视高度 → --app-height（html/body/#app 共用）。实现与手机版入口共用同一份，
// 见 src/app-height.js 顶部说明。
installAppHeightSync()
// 输入诊断的事件留痕（只在内存里，拦下多余退格时自动存一份到开发机），见 src/ime-trace.js
installImeTrace()
restoreLinkedProject()

// 词条按语言分块，首屏只下载当前语言那一份；先等它到了再渲染（t() 是同步的）
loadCatalog(getLocale()).then(() => {
  createRoot(document.getElementById('root')).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
})
