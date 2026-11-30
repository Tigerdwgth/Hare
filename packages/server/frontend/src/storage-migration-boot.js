// 两个入口（桌面版 src/main.jsx、手机版 src/mobile/main.jsx）的**第一条** import。
//
// 模块按 import 的先后求值：排在第一条，才能赶在别的模块读存储之前把旧键搬好 ——
// 有的模块在加载或第一次渲染时就读（文档面板的宽度、提示音开关），晚一步它们读到的就是空的。
import { migrateRenamedStorage } from './storage-migration.js';

migrateRenamedStorage();
