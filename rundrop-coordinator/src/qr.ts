import QRCode from "qrcode";

/** PNG data URL for a QR encoding the given payload (the preimage transport string). */
export async function qrDataUrl(payload: string): Promise<string> {
  return QRCode.toDataURL(payload, {
    errorCorrectionLevel: "M",
    margin: 1,
    width: 320,
  });
}

/** Canonical QR payload the rider app scans: "rundrop:<id>:<preimageB64url>". */
export function qrPayload(deliveryId: string, preimageB64url: string): string {
  return `rundrop:${deliveryId}:${preimageB64url}`;
}
