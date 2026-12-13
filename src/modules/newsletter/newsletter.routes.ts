import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { subscribeNewsletter } from './newsletter.controller';

const newsletterLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many subscription requests. Please try again later.' },
});

const router = Router();

// Support both POST / and POST /subscribe for maximum compatibility with external callers
router.post('/', newsletterLimiter, subscribeNewsletter);
router.post('/subscribe', newsletterLimiter, subscribeNewsletter);

export default router;
export { router as newsletterRouter };
