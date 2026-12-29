import {
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";

export type Channel = "manual" | "email" | "sms";
export type Dispatch = {
  salt?: string;
  channel: Channel;
  send?: () => Promise<void>;
};

export function mode(env = process.env) {
  if (env.RUNDROP_STAGE === "testnet" && env.NOTIFICATION_MODE !== "manual")
    throw Error("Sprint requires manual mode");
  if (env.NOTIFICATION_MODE === "provider") {
    const email = !!(env.RESEND_API_KEY && env.RESEND_FROM);
    const sms = !!(env.TWILIO_SID && env.TWILIO_TOKEN && env.TWILIO_FROM);
    if (!email && !sms) throw Error("No notification provider configured");
    return { email, sms };
  }
  if (env.NOTIFICATION_MODE && env.NOTIFICATION_MODE !== "manual")
    throw Error("Unknown notification mode");
  if (
    (env.STELLAR_ESCROW || env.NODE_ENV === "production") &&
    env.RUNDROP_STAGE !== "testnet" &&
    env.NOTIFICATION_MODE !== "manual"
  )
    throw Error("Receiver delivery requires provider mode outside local demos");
  return null;
}
export function channelFor(contact: string) {
  if (/^\+[1-9]\d{7,14}$/.test(contact)) return "sms";
  if (/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(contact))
    return "email";
  throw new BadRequestException(
    "Use one email address or an international number beginning with +",
  );
}
export async function sendMessage(
  contact: string,
  text: string,
  key: string,
  subject = "Rundrop delivery update",
) {
  const channel = channelFor(contact);
  if (!mode()?.[channel])
    throw new ServiceUnavailableException("Channel unavailable");
  const env = process.env;
  try {
    const request =
      channel === "email"
        ? fetch("https://api.resend.com/emails", {
            method: "POST",
            headers: {
              Authorization: "Bearer " + env.RESEND_API_KEY,
              "Content-Type": "application/json",
              "Idempotency-Key": key,
            },
            body: JSON.stringify({
              from: env.RESEND_FROM,
              to: [contact],
              subject,
              text,
            }),
            redirect: "error",
            signal: AbortSignal.timeout(5000),
          })
        : fetch(
            "https://api.twilio.com/2010-04-01/Accounts/" +
              encodeURIComponent(env.TWILIO_SID!) +
              "/Messages.json",
            {
              method: "POST",
              headers: {
                Authorization:
                  "Basic " +
                  Buffer.from(env.TWILIO_SID + ":" + env.TWILIO_TOKEN).toString(
                    "base64",
                  ),
              },
              body: new URLSearchParams({
                From: env.TWILIO_FROM!,
                To: contact,
                Body: text,
              }),
              redirect: "error",
              signal: AbortSignal.timeout(5000),
            },
          );
    const response = await request;
    if (!response.ok) throw Error();
    const data = (await response.json()) as {
      id?: string;
      sid?: string;
      status: string;
    };
    if (
      channel === "email"
        ? !data.id
        : !data.sid ||
          ["failed", "undelivered", "canceled"].includes(data.status)
    )
      throw Error();
  } catch {
    throw new ServiceUnavailableException(
      "Receiver message could not be confirmed. Check the delivery before retrying.",
    );
  }
}
export function dispatch(
  id: string,
  contact: string | undefined,
  code: string,
): Dispatch {
  const available = mode();
  if (!available) return { channel: "manual" };
  const channel = channelFor(contact || "");
  if (!available[channel])
    throw new BadRequestException("This receiver channel is unavailable");
  const text =
    "Rundrop " +
    id.slice(0, 10) +
    ". Receiver code: " +
    code +
    ". Share only with your rider after receiving the parcel. This can release payment.";
  return { channel, send: () => sendMessage(contact!, text, id + "-code") };
}
