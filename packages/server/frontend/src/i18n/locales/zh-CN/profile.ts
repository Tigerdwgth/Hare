// 个人信息：头像、昵称（源语言）
import type { Domain } from '../../types';

export default {
  title: '个人信息',
  nicknameNotText: '昵称必须是文本',
  nicknameControlChars: '昵称不能包含换行或控制字符',
  nicknameTooLong: '昵称最多 {max} 个字符',
  noFileSelected: '没有选中文件',
  unsupportedImage: '只支持 PNG / JPEG / WebP / GIF / BMP 图片',
  imageTooLarge: '图片不能超过 {max}MB',
  imageDecodeFailed: '图片解码失败',
  canvasUnsupported: '当前浏览器不支持图片处理',
  imageProcessFailed: '这张图片处理失败',
  pickImageTitle: '点击选择图片，或把图片拖进来',
  pickImageHint: '点击选择图片，或拖进来',
  resetAvatar: '恢复默认头像',
  nickname: '昵称',
  nicknameEmptyHint: '留空则显示用户名 {username}',
  signInAccount: '登录账号 {username}',
  switchServer: '切换服务器',
} as const satisfies Domain;
