// qrcode 没有自带类型，这里只写用到的
declare module 'qrcode' {
  const qrcode: { toString(text: string, options: { type: 'svg'; margin: number }): Promise<string> };
  export default qrcode;
}
