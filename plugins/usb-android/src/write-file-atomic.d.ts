declare module "write-file-atomic" {
  export interface Options {
    chown?: { uid: number; gid: number };
    encoding?: BufferEncoding | null;
    fsync?: boolean;
    mode?: number;
    tmpfileCreated?: (tmpfile: string) => unknown;
  }

  export default function writeFileAtomic(
    filename: string,
    data: string | Uint8Array | Buffer,
    options?: BufferEncoding | Options,
  ): Promise<void>;
}
