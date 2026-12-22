import '../storage-migration-boot.js' // 必须是第一条：先把改名前的存储键搬好，见该文件
import { StrictMode } from 'react'
import '../motion.css'
import { createRoot } from 'react-dom/client'
import { getLocale, loadCatalog } from '../i18n'
import MobileApp from './MobileApp.jsx'
import { installAppHeightSync } from '../app-height.js'
import { restoreLinkedProject } from '../feishu-embed'

// 真实可视高度 → --app-height（html/body/#root 共用）。地址栏收放与软键盘弹出都会
// 改变真实可视高度，100vh/100dvh 都量不准，详见 src/app-height.js。
installAppHeightSync()
restoreLinkedProject()

// 词条按语言分块，首屏只下载当前语言那一份；先等它到了再渲染（t() 是同步的）
loadCatalog(getLocale()).then(() => {
  createRoot(document.getElementById('root')).render(
    <StrictMode>
      <MobileApp />
    </StrictMode>,
  )
})
