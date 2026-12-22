import { Router } from "express";
import { authenticateDashboard } from "../../middleware/authenticateDashboard";
import {
  createCustomAction,
  deleteCustomAction,
  deleteStoreIntegration,
  getIntegrations,
  testCustomAction,
  testStoreIntegrationRoute,
  updateCustomAction,
  upsertStoreIntegration,
} from "./integrations.controller";

const router = Router();

router.use(authenticateDashboard as any);

router.get("/", getIntegrations as any);

router.put("/store", upsertStoreIntegration as any);
router.post("/store/test", testStoreIntegrationRoute as any);
router.delete("/store/:id", deleteStoreIntegration as any);

router.post("/actions", createCustomAction as any);
router.patch("/actions/:id", updateCustomAction as any);
router.post("/actions/:id/test", testCustomAction as any);
router.delete("/actions/:id", deleteCustomAction as any);

export default router;
