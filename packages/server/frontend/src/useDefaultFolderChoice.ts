import { useState } from 'react';

/**
 * 新建会话时「归到默认文件夹」的勾选（默认勾上），和勾着时要归入的文件夹 id。
 * 桌面的新建会话对话框（FolderLaunch.tsx）与手机的新建面板共用。
 */
export function useDefaultFolderChoice(defaultFolder: { id: string } | null | undefined) {
  const [fileInto, setFileInto] = useState(true);
  return { fileInto, setFileInto, target: defaultFolder && fileInto ? defaultFolder.id : undefined };
}
