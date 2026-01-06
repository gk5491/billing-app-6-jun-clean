/**
 * Email Queue Service
 * 
 * Handles asynchronous email processing with retry logic
 */

import Bull from 'bull';
import { EmailProviderAdapter } from './emailProviderAdapter';
import { db } from '../database/index';
import { emailAudits } from '../database/schema';
import { eq, sql } from 'drizzle-orm';

interface EmailJob {
  auditId: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  bodyHtml: string;
  bodyText: string;
  attachments?: Array<{
    filename: string;
    content: Buffer;
    contentType?: string;
  }>;
}

export class EmailQueue {
  private static queue: Bull.Queue<EmailJob>;
  
  /**
   * Initialize email queue
   */
  static initialize() {
    const redisConfig = process.env.REDIS_URL
      ? process.env.REDIS_URL
      : {
          host: process.env.REDIS_HOST || 'localhost',
          port: parseInt(process.env.REDIS_PORT || '6379'),
        };
    
    this.queue = new Bull('email-queue', typeof redisConfig === 'string' ? redisConfig : `redis://${redisConfig.host}:${redisConfig.port}`, {
      defaultJobOptions: {
        attempts: 5,
        backoff: {
          type: 'exponential',
          delay: 60000, // Start with 1 minute
        },
        removeOnComplete: 100, // Keep last 100 completed jobs
        removeOnFail: false, // Keep failed jobs for debugging
      },
    });
    
    // Process emails
    this.queue.process(async (job) => {
      return await this.processEmail(job.data);
    });
    
    // Event handlers
    this.queue.on('completed', (job) => {
      console.log(`✅ Email job ${job.id} completed`);
    });
    
    this.queue.on('failed', (job, err) => {
      console.error(`❌ Email job ${job?.id} failed:`, err.message);
    });
    
    console.log('✅ Email Queue initialized');
  }
  
  /**
   * Enqueue email for sending
   */
  static async enqueue(job: EmailJob): Promise<void> {
    if (!this.queue) {
      this.initialize();
    }
    
    await this.queue.add(job, {
      jobId: job.auditId, // Idempotency - prevents duplicate sends
    });
    
    console.log(`📧 Email queued for sending:`, {
      auditId: job.auditId,
      to: job.to,
      subject: job.subject,
    });
  }
  
  /**
   * Process email job
   */
  private static async processEmail(job: EmailJob): Promise<void> {
    try {
      // Update audit status to sending
      await db.update(emailAudits)
        .set({ 
          status: 'sending',
          attempts: sql`${emailAudits.attempts} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(emailAudits.id, job.auditId));
      
      // Send via SMTP provider
      const result = await EmailProviderAdapter.send({
        to: job.to,
        cc: job.cc,
        bcc: job.bcc,
        subject: job.subject,
        html: job.bodyHtml,
        text: job.bodyText,
        attachments: job.attachments,
      });
      
      // Update audit with success
      await db.update(emailAudits)
        .set({
          status: 'sent',
          sentAt: new Date(),
          providerMessageId: result.messageId,
          providerResponse: JSON.stringify(result.response),
          updatedAt: new Date(),
        })
        .where(eq(emailAudits.id, job.auditId));
      
      console.log(`✅ Email sent successfully: ${result.messageId}`);
      
    } catch (error: any) {
      console.error(`❌ Email send failed:`, error.message);
      
      // Update audit with failure
      await db.update(emailAudits)
        .set({
          status: 'failed',
          errorMessage: error.message,
          updatedAt: new Date(),
        })
        .where(eq(emailAudits.id, job.auditId));
      
      throw error; // Trigger retry by Bull
    }
  }
  
  /**
   * Get queue statistics
   */
  static async getStats() {
    if (!this.queue) {
      return null;
    }
    
    const [waiting, active, completed, failed, delayed] = await Promise.all([
      this.queue.getWaitingCount(),
      this.queue.getActiveCount(),
      this.queue.getCompletedCount(),
      this.queue.getFailedCount(),
      this.queue.getDelayedCount(),
    ]);
    
    return {
      waiting,
      active,
      completed,
      failed,
      delayed,
      total: waiting + active + completed + failed + delayed,
    };
  }
  
  /**
   * Clean up old jobs
   */
  static async cleanup(grace: number = 24 * 60 * 60 * 1000) {
    if (!this.queue) {
      return;
    }
    
    await this.queue.clean(grace, 'completed');
    await this.queue.clean(grace * 7, 'failed'); // Keep failed jobs for 7 days
    
    console.log('✅ Email queue cleaned up');
  }
}

export default EmailQueue;
