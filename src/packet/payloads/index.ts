import { PAYLOAD_TYPE, type PayloadType } from '../../constants/packet.js';
import { type AckPayload, decodeAck, encodeAck } from './ack.js';
import { type AdvertPayload, decodeAdvert, encodeAdvert } from './advert.js';
import { type ControlPayload, decodeControl, encodeControl } from './control.js';
import {
  type AnonReqPayload,
  type DatagramPayload,
  decodeAnonReq,
  decodeDatagram,
  decodeGroup,
  encodeAnonReq,
  encodeDatagram,
  encodeGroup,
  type GroupPayload,
} from './datagram.js';
import { decodeMultipart, encodeMultipart, type MultipartPayload } from './multipart.js';
import { decodeRawCustom, encodeRawCustom, type RawCustomPayload } from './rawCustom.js';
import { decodeTrace, encodeTrace, type TracePayload } from './trace.js';

export * from './ack.js';
export * from './advert.js';
export * from './advertData.js';
export * from './control.js';
export * from './datagram.js';
export * from './multipart.js';
export * from './rawCustom.js';
export * from './trace.js';

/** Structurally decoded payload, discriminated by the PAYLOAD_TYPE key name. */
export type DecodedPayload =
  | ({ type: 'REQ' } & DatagramPayload)
  | ({ type: 'RESPONSE' } & DatagramPayload)
  | ({ type: 'TXT_MSG' } & DatagramPayload)
  | ({ type: 'PATH' } & DatagramPayload)
  | ({ type: 'ACK' } & AckPayload)
  | ({ type: 'ADVERT' } & AdvertPayload)
  | ({ type: 'GRP_TXT' } & GroupPayload)
  | ({ type: 'GRP_DATA' } & GroupPayload)
  | ({ type: 'ANON_REQ' } & AnonReqPayload)
  | ({ type: 'TRACE' } & TracePayload)
  | ({ type: 'MULTIPART' } & MultipartPayload)
  | { type: 'CONTROL'; control: ControlPayload }
  | ({ type: 'RAW_CUSTOM' } & RawCustomPayload)
  /** Unassigned payload types (0x0C–0x0E): bytes kept verbatim. */
  | { type: 'UNKNOWN'; payloadType: number; data: Uint8Array };

export type DecodedPayloadType = DecodedPayload['type'];

/** Decode a payload by its packet payload type. Throws PacketFormatError on structural errors. */
export function decodePayload(payloadType: PayloadType, payload: Uint8Array): DecodedPayload {
  switch (payloadType) {
    case PAYLOAD_TYPE.REQ:
      return { type: 'REQ', ...decodeDatagram(payload) };
    case PAYLOAD_TYPE.RESPONSE:
      return { type: 'RESPONSE', ...decodeDatagram(payload) };
    case PAYLOAD_TYPE.TXT_MSG:
      return { type: 'TXT_MSG', ...decodeDatagram(payload) };
    case PAYLOAD_TYPE.PATH:
      return { type: 'PATH', ...decodeDatagram(payload) };
    case PAYLOAD_TYPE.ACK:
      return { type: 'ACK', ...decodeAck(payload) };
    case PAYLOAD_TYPE.ADVERT:
      return { type: 'ADVERT', ...decodeAdvert(payload) };
    case PAYLOAD_TYPE.GRP_TXT:
      return { type: 'GRP_TXT', ...decodeGroup(payload) };
    case PAYLOAD_TYPE.GRP_DATA:
      return { type: 'GRP_DATA', ...decodeGroup(payload) };
    case PAYLOAD_TYPE.ANON_REQ:
      return { type: 'ANON_REQ', ...decodeAnonReq(payload) };
    case PAYLOAD_TYPE.TRACE:
      return { type: 'TRACE', ...decodeTrace(payload) };
    case PAYLOAD_TYPE.MULTIPART:
      return { type: 'MULTIPART', ...decodeMultipart(payload) };
    case PAYLOAD_TYPE.CONTROL:
      return { type: 'CONTROL', control: decodeControl(payload) };
    case PAYLOAD_TYPE.RAW_CUSTOM:
      return { type: 'RAW_CUSTOM', ...decodeRawCustom(payload) };
    default:
      return { type: 'UNKNOWN', payloadType, data: payload.slice() };
  }
}

/** Encode a typed payload; returns the packet payload type and bytes. */
export function encodePayload(p: DecodedPayload): { payloadType: PayloadType; payload: Uint8Array } {
  switch (p.type) {
    case 'REQ':
    case 'RESPONSE':
    case 'TXT_MSG':
    case 'PATH':
      return { payloadType: PAYLOAD_TYPE[p.type], payload: encodeDatagram(p) };
    case 'ACK':
      return { payloadType: PAYLOAD_TYPE.ACK, payload: encodeAck(p) };
    case 'ADVERT':
      return { payloadType: PAYLOAD_TYPE.ADVERT, payload: encodeAdvert(p) };
    case 'GRP_TXT':
    case 'GRP_DATA':
      return { payloadType: PAYLOAD_TYPE[p.type], payload: encodeGroup(p) };
    case 'ANON_REQ':
      return { payloadType: PAYLOAD_TYPE.ANON_REQ, payload: encodeAnonReq(p) };
    case 'TRACE':
      return { payloadType: PAYLOAD_TYPE.TRACE, payload: encodeTrace(p) };
    case 'MULTIPART':
      return { payloadType: PAYLOAD_TYPE.MULTIPART, payload: encodeMultipart(p) };
    case 'CONTROL':
      return { payloadType: PAYLOAD_TYPE.CONTROL, payload: encodeControl(p.control) };
    case 'RAW_CUSTOM':
      return { payloadType: PAYLOAD_TYPE.RAW_CUSTOM, payload: encodeRawCustom(p) };
    case 'UNKNOWN':
      return { payloadType: p.payloadType, payload: p.data.slice() };
  }
}
