import '../storage-migration-boot.js' // 必须是第一条：先把改名前的存储键搬好，见该文件
import { StrictMode } from 'react'
import '../motion.css'
import { createRoot } from 'react-dom/client'
import { getLocale, loadCatalog } from '../i18n'
import MobileApp from './MobileApp.jsx'
import { installAppHeightSync } from '../app-height.js'
import { restoreLinkedProject } from '../feishu-link'
import { loadTabletHeader, prefetchChunk } from '../lazy-chunk'
import { onTablet } from './tablet-halves'

// 真实可视高度 → --app-height（html/body/#root 共用）。地址栏收放与软键盘弹出都会
// 改变真实可视高度，100vh/100dvh 都量不准，详见 src/app-height.js。
installAppHeightSync()
restoreLinkedProject()

// 词条按语言分块，首屏只下载当前语言那一份；先等它到了再渲染（t() 是同步的）。
// 在 Hare app 里还要先和 app 握手：登录票在它手里。没有应答就只显示出错页（native/start.tsx）。
// 平板的顶栏多一块，先拉好，免得画出来以后又挤一下；没拉到也照常打开，只是少这两个按钮
const inApp = window.hareNative || window.webkit?.messageHandlers?.hareNative
Promise.all([loadCatalog(getLocale()), inApp && import('../native/start').then(m => m.startNative()), onTablet() && prefetchChunk(loadTabletHeader, true)]).then(([, failure]) => {
  createRoot(document.getElementById('root')).render(
    <StrictMode>
      {failure || <MobileApp />}
    </StrictMode>,
  )
})
