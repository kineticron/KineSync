declare module "crypto-js" {
  interface WordArray {
    words: number[];
    toString(encoder?: unknown): string;
  }
  const CryptoJS: {
    SHA256(value: string): WordArray;
    HmacSHA1(message: WordArray, key: WordArray): WordArray;
    enc: { Hex: unknown; Utf8: { parse(value: string): WordArray } };
    lib: { WordArray: { create(words: number[]): WordArray } };
  };
  export default CryptoJS;
}
