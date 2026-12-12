import { Router, type IRouter } from "express";
import authRouter from "./auth";
import googleAuthRouter from "./google-auth";
import passwordAuthRouter from "./password-auth";
import healthRouter from "./health";
import vendorWatchRouter from "./vendor-watch";
import vendorWatchServicesRouter from "./vendor-watch-services";
import vendorWatchAdminRouter from "./vendor-watch-admin";
import workspacesRouter from "./workspaces";
import slackRouter from "./slack";
import enterpriseInquiriesRouter from "./enterprise-inquiries";
import paddleRouter from "./vendor-watch-paddle";
import vendorWatchPlatformAdminRouter from "./vendor-watch-platform-admin";
import {
  requireVendorWatchAdmin,
  requireVendorWatchAuth,
  requireVendorWatchAccountNotPlatformSuspended,
  requireVendorWatchPlatformOperator,
} from "../lib/vendor-watch-auth";

const router: IRouter = Router();

router.use(healthRouter);
router.use(authRouter);
router.use(googleAuthRouter);
router.use(passwordAuthRouter);
router.use(requireVendorWatchAccountNotPlatformSuspended, workspacesRouter);
router.use(enterpriseInquiriesRouter);
router.use(paddleRouter);
router.use(slackRouter);
router.use(requireVendorWatchAuth, vendorWatchRouter);
router.use(requireVendorWatchAuth, vendorWatchServicesRouter);
router.use(
  "/platform",
  requireVendorWatchAuth,
  requireVendorWatchPlatformOperator,
  vendorWatchPlatformAdminRouter,
);
router.use(requireVendorWatchAuth, requireVendorWatchAdmin, vendorWatchAdminRouter);

export default router;
