/**
 * Email Trigger Service
 * 
 * Handles creation and processing of email triggers with guard middleware
 * Implements transaction-driven email system with opt-in automation
 */

import { db } from '../database';
import { 
  emailTriggers, 
  emailAudits, 
  contactPersons, 
  customers,
  workflowRules,
  customerWorkflowOptIns,
  emailRateLimits 
} from '../database/schema';
import { eq, and, gte, lte, sql } from 'drizzle-orm';
import { EmailQueue } from './emailQueue';
import { PDFGenerator } from './pdfGenerator';
import { EmailTemplateRenderer } from './emailTemplateRenderer';
import crypto from 'crypto';

// =====================================================
// Types & Interfaces
// =====================================================

export interface CreateEmailTriggerRequest {
  // Source
  transactionType?: 'invoice' | 'estimate' | 'sales_order' | 'credit_note' | 'payment';
  transactionId?: string;
  paymentId?: string;
  statementId?: string;
  workflowId?: string;
  userId?: string;
  
  // Customer & Recipients
  customerId: string;
  recipients: string[]; // Contact person IDs
  ccRecipients?: string[];
  bccRecipients?: string[];
  
  // Content
  templateId?: string;
  customSubject?: string;
  customBody?: string;
  
  // Attachments
  includePdf?: boolean;
  includePaymentLink?: boolean;
  additionalAttachments?: string[];
  
  // Scheduling
  sendMode: 'immediate' | 'scheduled' | 'workflow';
  scheduledAt?: Date;
  
  // Metadata
  metadata?: Record<string, any>;
}

export interface EmailGuardResult {
  allowed: boolean;
  reason?: string;
  warnings?: string[];
}

export interface EmailSendContext {
  customerId: string;
  transaction?: any;
  payment?: any;
  customer?: any;
}

// =====================================================
// Email Guard Middleware
// =====================================================

export class EmailGuard {
  private static readonly MAX_EMAILS_PER_DAY = 10;
  private static readonly MAX_REMINDER_EMAILS_PER_WEEK = 3;
  
  /**
   * Main guard check - ALL conditions must pass
   */
  static async validate(
    trigger: CreateEmailTriggerRequest,
    context: EmailSendContext
  ): Promise<EmailGuardResult> {
    const warnings: string[] = [];
    
    // 1. Check customer status
    const customerCheck = await this.checkCustomerStatus(context.customerId);
    if (!customerCheck.allowed) {
      return customerCheck;
    }
    
    // 2. Check transaction state
    if (context.transaction) {
      const transactionCheck = await this.checkTransactionState(context.transaction);
      if (!transactionCheck.allowed) {
        return transactionCheck;
      }
    }
    
    // 3. Validate recipients
    const recipientCheck = await this.validateRecipients(
      trigger.recipients,
      context.customerId
    );
    if (!recipientCheck.allowed) {
      return recipientCheck;
    }
    if (recipientCheck.warnings) {
      warnings.push(...recipientCheck.warnings);
    }
    
    // 4. Check send policy
    const policyCheck = await this.checkSendPolicy(trigger, context);
    if (!policyCheck.allowed) {
      return policyCheck;
    }
    
    // 5. Check workflow opt-in (if workflow-triggered)
    if (trigger.workflowId) {
      const workflowCheck = await this.checkWorkflowOptIn(
        context.customerId,
        trigger.workflowId
      );
      if (!workflowCheck.allowed) {
        return workflowCheck;
      }
    }
    
    // 6. Check rate limits
    const rateLimitCheck = await this.checkRateLimits(
      context.customerId,
      trigger.transactionType
    );
    if (!rateLimitCheck.allowed) {
      return rateLimitCheck;
    }
    
    return { 
      allowed: true, 
      warnings: warnings.length > 0 ? warnings : undefined 
    };
  }
  
  /**
   * Check customer is active
   */
  private static async checkCustomerStatus(customerId: string): Promise<EmailGuardResult> {
    const customer = await db.query.customers.findFirst({
      where: eq(customers.id, customerId)
    });
    
    if (!customer) {
      return { allowed: false, reason: 'Customer not found' };
    }
    
    if (customer.status !== 'active') {
      return { allowed: false, reason: 'Customer is inactive' };
    }
    
    return { allowed: true };
  }
  
  /**
   * Check transaction is not in draft state
   */
  private static async checkTransactionState(transaction: any): Promise<EmailGuardResult> {
    if (transaction.isDraft === true) {
      return { allowed: false, reason: 'Transaction is in draft state' };
    }
    
    if (transaction.status === 'void' || transaction.status === 'deleted') {
      return { allowed: false, reason: 'Transaction is void or deleted' };
    }
    
    return { allowed: true };
  }
  
  /**
   * Validate all recipients exist, belong to customer, and are not unsubscribed
   */
  private static async validateRecipients(
    recipientIds: string[],
    customerId: string
  ): Promise<EmailGuardResult> {
    if (!recipientIds || recipientIds.length === 0) {
      return { allowed: false, reason: 'No recipients specified' };
    }
    
    const contacts = await db.query.contactPersons.findMany({
      where: sql`${contactPersons.id} IN (${sql.join(recipientIds.map(id => sql`${id}`), sql`, `)})`,
    });
    
    if (contacts.length === 0) {
      return { allowed: false, reason: 'No valid recipients found' };
    }
    
    const warnings: string[] = [];
    
    for (const contact of contacts) {
      // Check customer ownership
      if (contact.customerId !== customerId) {
        return { 
          allowed: false, 
          reason: `Recipient ${contact.email} does not belong to customer` 
        };
      }
      
      // Check unsubscribed
      if (contact.unsubscribed) {
        return { 
          allowed: false, 
          reason: `Recipient ${contact.email} has unsubscribed` 
        };
      }
      
      // Check email validity
      if (!this.isValidEmail(contact.email)) {
        return { 
          allowed: false, 
          reason: `Recipient ${contact.email} has invalid email format` 
        };
      }
    }
    
    // Warning if not all requested recipients found
    if (contacts.length < recipientIds.length) {
      warnings.push(`Some recipients not found (requested: ${recipientIds.length}, found: ${contacts.length})`);
    }
    
    return { allowed: true, warnings };
  }
  
  /**
   * Check if email format is valid
   */
  private static isValidEmail(email: string): boolean {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return emailRegex.test(email);
  }
  
  /**
   * Check send policy based on transaction type
   */
  private static async checkSendPolicy(
    trigger: CreateEmailTriggerRequest,
    context: EmailSendContext
  ): Promise<EmailGuardResult> {
    // For manual sends (userId present) - always allowed if other checks pass
    if (trigger.userId) {
      return { allowed: true };
    }
    
    // For workflow sends - must have workflow ID
    if (trigger.sendMode === 'workflow' && !trigger.workflowId) {
      return { 
        allowed: false, 
        reason: 'Workflow send mode requires workflow ID' 
      };
    }
    
    // For transaction emails - require explicit send flag or workflow
    if (trigger.transactionType && !trigger.workflowId && !trigger.userId) {
      return { 
        allowed: false, 
        reason: 'Transaction emails require explicit manual send or workflow' 
      };
    }
    
    return { allowed: true };
  }
  
  /**
   * Check workflow opt-in for customer
   */
  private static async checkWorkflowOptIn(
    customerId: string,
    workflowId: string
  ): Promise<EmailGuardResult> {
    const workflow = await db.query.workflowRules.findFirst({
      where: eq(workflowRules.id, workflowId)
    });
    
    if (!workflow) {
      return { allowed: false, reason: 'Workflow not found' };
    }
    
    if (!workflow.enabled) {
      return { allowed: false, reason: 'Workflow is disabled' };
    }
    
    // Check if opt-in is required
    if (workflow.optInRequired) {
      const optIn = await db.query.customerWorkflowOptIns.findFirst({
        where: and(
          eq(customerWorkflowOptIns.customerId, customerId),
          eq(customerWorkflowOptIns.workflowId, workflowId)
        )
      });
      
      if (!optIn || !optIn.optedIn) {
        return { 
          allowed: false, 
          reason: 'Customer has not opted into this workflow' 
        };
      }
    }
    
    // Check scope
    if (workflow.scope === 'customer') {
      const scopeIds = workflow.scopeIds as string[];
      if (!scopeIds || !scopeIds.includes(customerId)) {
        return { 
          allowed: false, 
          reason: 'Customer not in workflow scope' 
        };
      }
    }
    
    return { allowed: true };
  }
  
  /**
   * Check rate limits per customer
   */
  private static async checkRateLimits(
    customerId: string,
    emailType?: string
  ): Promise<EmailGuardResult> {
    const now = new Date();
    const windowStart = new Date(now.getTime() - 24 * 60 * 60 * 1000); // Last 24 hours
    
    // Get or create rate limit record
    let rateLimit = await db.query.emailRateLimits.findFirst({
      where: and(
        eq(emailRateLimits.customerId, customerId),
        gte(emailRateLimits.windowEnd, now)
      )
    });
    
    if (!rateLimit) {
      // Create new window
      return { allowed: true }; // First email in this window
    }
    
    // Check total emails
    if (rateLimit.totalEmailsSent >= rateLimit.maxTotalEmails) {
      return { 
        allowed: false, 
        reason: `Rate limit exceeded: ${rateLimit.totalEmailsSent}/${rateLimit.maxTotalEmails} emails sent in 24h` 
      };
    }
    
    // Check document emails
    if (emailType === 'document' && rateLimit.documentEmailsSent >= rateLimit.maxDocumentEmails) {
      return { 
        allowed: false, 
        reason: `Document email limit exceeded: ${rateLimit.documentEmailsSent}/${rateLimit.maxDocumentEmails}` 
      };
    }
    
    return { allowed: true };
  }
}

// =====================================================
// Email Trigger Service
// =====================================================

export class EmailTriggerService {
  /**
   * Create email trigger with guard validation
   */
  static async createTrigger(
    request: CreateEmailTriggerRequest,
    context: EmailSendContext
  ): Promise<{ triggerId: string; auditId: string; warnings?: string[] }> {
    // 1. Run guard middleware
    const guardResult = await EmailGuard.validate(request, context);
    
    if (!guardResult.allowed) {
      throw new Error(`Email blocked: ${guardResult.reason}`);
    }
    
    // 2. Create trigger record
    const [trigger] = await db.insert(emailTriggers).values({
      transactionType: request.transactionType,
      transactionId: request.transactionId,
      paymentId: request.paymentId,
      statementId: request.statementId,
      workflowId: request.workflowId,
      userId: request.userId,
      customerId: request.customerId,
      recipients: JSON.stringify(request.recipients),
      ccRecipients: request.ccRecipients ? JSON.stringify(request.ccRecipients) : null,
      bccRecipients: request.bccRecipients ? JSON.stringify(request.bccRecipients) : null,
      templateId: request.templateId,
      customSubject: request.customSubject,
      customBody: request.customBody,
      includePdf: request.includePdf ?? true,
      includePaymentLink: request.includePaymentLink ?? false,
      additionalAttachments: request.additionalAttachments ? JSON.stringify(request.additionalAttachments) : null,
      sendMode: request.sendMode,
      scheduledAt: request.scheduledAt,
      metadata: request.metadata ? JSON.stringify(request.metadata) : null,
    }).returning();
    
    // 3. Process trigger based on send mode
    let auditId: string;
    
    if (request.sendMode === 'immediate') {
      auditId = await this.processImmediateSend(trigger.id, request, context);
    } else if (request.sendMode === 'scheduled') {
      auditId = await this.queueScheduledSend(trigger.id, request, context);
    } else {
      auditId = await this.queueWorkflowSend(trigger.id, request, context);
    }
    
    // 4. Update rate limits
    await this.updateRateLimits(request.customerId, request.transactionType);
    
    return {
      triggerId: trigger.id,
      auditId,
      warnings: guardResult.warnings
    };
  }
  
  /**
   * Process immediate email send
   */
  private static async processImmediateSend(
    triggerId: string,
    request: CreateEmailTriggerRequest,
    context: EmailSendContext
  ): Promise<string> {
    // 1. Resolve recipients to email addresses
    const recipients = await this.resolveRecipients(request.recipients);
    
    // 2. Render email content
    const content = await EmailTemplateRenderer.render({
      templateId: request.templateId || 'tpl_invoice_default',
      context: {
        transaction: context.transaction,
        customer: context.customer,
        payment: context.payment,
        contacts: recipients,
      },
      customSubject: request.customSubject,
      customBody: request.customBody,
    });
    
    // 3. Generate PDF if needed
    let attachments: any[] = [];
    if (request.includePdf && context.transaction) {
      const pdf = await PDFGenerator.generateTransactionPDF(context.transaction);
      attachments.push({
        filename: `${context.transaction.type}_${context.transaction.number}.pdf`,
        content: pdf,
        contentHash: this.hashContent(pdf),
        size: pdf.length,
      });
    }
    
    // 4. Create audit record
    const [audit] = await db.insert(emailAudits).values({
      triggerId,
      toAddresses: JSON.stringify(recipients.map(r => r.email)),
      ccAddresses: null,
      bccAddresses: null,
      subject: content.subject,
      bodyHash: this.hashContent(content.bodyHtml),
      attachments: JSON.stringify(attachments.map(a => ({
        filename: a.filename,
        contentHash: a.contentHash,
        size: a.size,
      }))),
      status: 'queued',
      attempts: 0,
    }).returning();
    
    // 5. Queue for sending
    await EmailQueue.enqueue({
      auditId: audit.id,
      to: recipients.map(r => r.email),
      subject: content.subject,
      bodyHtml: content.bodyHtml,
      bodyText: content.bodyText,
      attachments,
    });
    
    return audit.id;
  }
  
  /**
   * Queue scheduled email send
   */
  private static async queueScheduledSend(
    triggerId: string,
    request: CreateEmailTriggerRequest,
    context: EmailSendContext
  ): Promise<string> {
    // Create audit in scheduled state
    const recipients = await this.resolveRecipients(request.recipients);
    
    const [audit] = await db.insert(emailAudits).values({
      triggerId,
      toAddresses: JSON.stringify(recipients.map(r => r.email)),
      ccAddresses: null,
      bccAddresses: null,
      subject: `Scheduled: ${request.customSubject || 'Transaction email'}`,
      bodyHash: '',
      attachments: null,
      status: 'queued',
      attempts: 0,
    }).returning();
    
    // Schedule will be picked up by worker
    return audit.id;
  }
  
  /**
   * Queue workflow-triggered email
   */
  private static async queueWorkflowSend(
    triggerId: string,
    request: CreateEmailTriggerRequest,
    context: EmailSendContext
  ): Promise<string> {
    // Similar to immediate, but marked as workflow-triggered
    return this.processImmediateSend(triggerId, request, context);
  }
  
  /**
   * Resolve contact person IDs to full contact objects
   */
  private static async resolveRecipients(recipientIds: string[]): Promise<any[]> {
    return await db.query.contactPersons.findMany({
      where: sql`${contactPersons.id} IN (${sql.join(recipientIds.map(id => sql`${id}`), sql`, `)})`,
    });
  }
  
  /**
   * Hash content for audit trail
   */
  private static hashContent(content: string | Buffer): string {
    return crypto.createHash('sha256').update(content).digest('hex');
  }
  
  /**
   * Update rate limits after send
   */
  private static async updateRateLimits(
    customerId: string,
    emailType?: string
  ): Promise<void> {
    const now = new Date();
    const windowStart = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const windowEnd = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    
    // Upsert rate limit record
    await db.insert(emailRateLimits).values({
      customerId,
      windowStart,
      windowEnd,
      documentEmailsSent: emailType === 'document' ? 1 : 0,
      reminderEmailsSent: emailType === 'reminder' ? 1 : 0,
      totalEmailsSent: 1,
    }).onConflictDoUpdate({
      target: [emailRateLimits.customerId, emailRateLimits.windowStart],
      set: {
        documentEmailsSent: sql`${emailRateLimits.documentEmailsSent} + ${emailType === 'document' ? 1 : 0}`,
        reminderEmailsSent: sql`${emailRateLimits.reminderEmailsSent} + ${emailType === 'reminder' ? 1 : 0}`,
        totalEmailsSent: sql`${emailRateLimits.totalEmailsSent} + 1`,
      },
    });
  }
}

// =====================================================
// Export
// =====================================================

export default EmailTriggerService;
