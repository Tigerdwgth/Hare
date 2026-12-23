// Profile: avatar and nickname. The key set must match ../zh-CN/profile.ts
import type { DomainShape } from '../../types';
import type zh from '../zh-CN/profile';

const en: DomainShape<typeof zh> = {
  title: 'Profile',
  nicknameNotText: 'The nickname must be text',
  nicknameControlChars: 'The nickname cannot contain line breaks or control characters',
  nicknameTooLong: 'The nickname can be at most {max} characters',
  noFileSelected: 'No file selected',
  unsupportedImage: 'Only PNG, JPEG, WebP, GIF and BMP images are supported',
  imageTooLarge: 'The image must be smaller than {max} MB',
  imageDecodeFailed: 'Could not decode the image',
  canvasUnsupported: 'This browser cannot process images',
  imageProcessFailed: 'Could not process this image',
  pickImageTitle: 'Click to choose an image, or drag one here',
  pickImageHint: 'Click to choose an image, or drag one here',
  resetAvatar: 'Use the default avatar',
  nickname: 'Nickname',
  nicknameEmptyHint: 'Leave empty to show your username, {username}',
  signInAccount: 'Signed in as {username}',
  switchServer: 'Switch server',
};

export default en;
