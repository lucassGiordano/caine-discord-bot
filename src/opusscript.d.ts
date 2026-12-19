declare module 'opusscript' {
  export default class OpusScript {
    static Application: { VOIP: number; AUDIO: number; RESTRICTED_LOWDELAY: number };
    constructor(sampleRate?: number, channels?: number, application?: number);
    decode(buffer: Buffer): Buffer;
    encode(buffer: Buffer, frameSize?: number): Buffer;
    delete(): void;
  }
}
