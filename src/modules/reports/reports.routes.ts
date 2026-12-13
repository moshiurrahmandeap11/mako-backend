import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { submitBugReport } from './reports.controller';

const bugReportLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many bug reports submitted. Please try again later.' },
});

export const reportsRouter = Router();

reportsRouter.post('/bug', bugReportLimiter, submitBugReport);
