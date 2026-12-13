import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { submitContactInquiry } from './contact.controller';

const contactLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many contact requests. Please try again later.' },
});

export const contactRouter = Router();

contactRouter.post('/', contactLimiter, submitContactInquiry);
