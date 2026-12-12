import { createHash } from "node:crypto";
import { Router, type IRouter } from "express";
import { rateLimit } from "express-rate-limit";
import {
  SubmitContactMessageBody,
  SubmitContactMessageResponse,
  SubmitEnterpriseInquiryBody,
  SubmitEnterpriseInquiryResponse,
} from "@workspace/api-zod";
import {
  sendEnterpriseInquiry,
  sendPublicContactMessage,
} from "../lib/vendor-watch-enterprise-inquiry";

const router: IRouter = Router();
const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1_000;
const RATE_LIMIT_MAX = 3;
const inquiryAttempts = new Map<string, { windowStartedAt: number; count: number }>();
const publicInquiryIpLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  limit: 5,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  handler: (_req, res): void => {
    res.status(429).json({ error: "Please wait before submitting another message." });
  },
});

function hasExceededRateLimit(clientId: string, now = Date.now()): boolean {
  const entry = inquiryAttempts.get(clientId);
  if (!entry || now - entry.windowStartedAt >= RATE_LIMIT_WINDOW_MS) {
    if (inquiryAttempts.size > 2_000) {
      for (const [key, attempt] of inquiryAttempts) {
        if (now - attempt.windowStartedAt >= RATE_LIMIT_WINDOW_MS) {
          inquiryAttempts.delete(key);
        }
      }
    }
    inquiryAttempts.set(clientId, { windowStartedAt: now, count: 1 });
    return false;
  }
  if (entry.count >= RATE_LIMIT_MAX) return true;
  entry.count += 1;
  return false;
}

router.post("/enterprise-inquiries", publicInquiryIpLimiter, async (req, res): Promise<void> => {
  const body = SubmitEnterpriseInquiryBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Please complete all required inquiry fields." });
    return;
  }

  // Quietly accept bot submissions without forwarding them to the contact inbox.
  if (body.data.website?.trim()) {
    res.status(202).json(SubmitEnterpriseInquiryResponse.parse({ accepted: true }));
    return;
  }

  const input = {
    name: body.data.name.trim(),
    email: body.data.email.trim(),
    organization: body.data.organization.trim(),
    teamSize: body.data.teamSize,
    providerInterests: body.data.providerInterests?.trim(),
    timeline: body.data.timeline?.trim(),
    requirements: body.data.requirements.trim(),
  };
  if (
    !input.name
    || !input.organization
    || input.requirements.length < 20
  ) {
    res.status(400).json({ error: "Please complete all required inquiry fields." });
    return;
  }

  const rateLimitKey = createHash("sha256")
    .update(input.email.toLowerCase())
    .digest("hex");
  if (hasExceededRateLimit(rateLimitKey)) {
    res.status(429).json({ error: "Please wait before submitting another inquiry." });
    return;
  }

  try {
    await sendEnterpriseInquiry(input);
    req.log.info({ teamSize: input.teamSize }, "Enterprise inquiry delivered");
    res.status(202).json(SubmitEnterpriseInquiryResponse.parse({ accepted: true }));
  } catch (error) {
    req.log.error({ err: error }, "Enterprise inquiry email delivery failed");
    res.status(502).json({
      error: "We could not send your inquiry right now. Please email contact@vendorseye.com.",
    });
  }
});

router.post("/contact-messages", publicInquiryIpLimiter, async (req, res): Promise<void> => {
  const body = SubmitContactMessageBody.safeParse(req.body);
  if (!body.success) {
    res.status(400).json({ error: "Please complete all required contact fields." });
    return;
  }

  if (body.data.website?.trim()) {
    res.status(202).json(SubmitContactMessageResponse.parse({ accepted: true }));
    return;
  }

  const input = {
    name: body.data.name.trim(),
    email: body.data.email.trim(),
    subject: body.data.subject.trim(),
    message: body.data.message.trim(),
  };
  if (!input.name || !input.subject || input.message.length < 10) {
    res.status(400).json({ error: "Please complete all required contact fields." });
    return;
  }

  const rateLimitKey = createHash("sha256")
    .update(input.email.toLowerCase())
    .digest("hex");
  if (hasExceededRateLimit(rateLimitKey)) {
    res.status(429).json({ error: "Please wait before sending another message." });
    return;
  }

  try {
    await sendPublicContactMessage(input);
    req.log.info({ subjectLength: input.subject.length }, "Public contact message delivered");
    res.status(202).json(SubmitContactMessageResponse.parse({ accepted: true }));
  } catch (error) {
    req.log.error({ err: error }, "Public contact message email delivery failed");
    res.status(502).json({
      error: "We could not send your message right now. Please try again or email contact@vendorseye.com.",
    });
  }
});

export default router;
