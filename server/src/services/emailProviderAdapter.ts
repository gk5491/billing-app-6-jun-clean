/**
 * Email Provider Adapter - SMTP Implementation
 * 
 * Sends emails through organization SMTP server using nodemailer
 */

import nodemailer from 'nodemailer';
import type { Transporter } from 'nodemailer';

interface EmailParams {
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  html: string;
  text: string;
  attachments?: Array<{
    filename: string;
    content: Buffer;
    contentType?: string;
  }>;
}

export class EmailProviderAdapter {
  private static transporter: Transporter;
  
  /**
   * Initialize SMTP transporter
   */
  static initialize() {
    this.transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com',
      port: parseInt(process.env.SMTP_PORT || '465'),
      secure: process.env.SMTP_SECURE === 'true' || process.env.SMTP_PORT === '465',
      auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS,
      },
      tls: {
        rejectUnauthorized: false,
      },
      debug: true,
      logger: true,
    });
    
    console.log('✅ SMTP Email Provider initialized');
  }
  
  /**
   * Verify SMTP connection
   */
  static async verify(): Promise<boolean> {
    try {
      if (!this.transporter) this.initialize();
      await this.transporter.verify();
      console.log('✅ SMTP connection verified successfully');
      return true;
    } catch (error: any) {
      console.error('❌ SMTP connection failed:', error.message);
      return false;
    }
  }
  
  /**
   * Send email via SMTP
   */
  static async send(params: EmailParams): Promise<{
    messageId: string;
    response: any;
  }> {
    if (!this.transporter) {
      this.initialize();
    }
    
    const mailOptions = {
      from: {
        name: process.env.EMAIL_FROM_NAME || 'Billing System',
        address: process.env.SMTP_USER || 'noreply@company.com',
      },
      to: params.to.join(', '),
      cc: params.cc?.join(', '),
      bcc: params.bcc?.join(', '),
      subject: params.subject,
      html: params.html,
      text: params.text,
      attachments: params.attachments?.map(att => ({
        filename: att.filename,
        content: att.content,
        contentType: att.contentType || 'application/pdf',
      })),
    };
    
    try {
      const info = await this.transporter.sendMail(mailOptions);
      
      console.log('✅ Email sent successfully:', {
        messageId: info.messageId,
        to: params.to,
        subject: params.subject,
        response: info.response,
        envelope: info.envelope
      });
      
      return {
        messageId: info.messageId,
        response: info.response,
      };
    } catch (error: any) {
      console.error('❌ Failed to send email:', error.message);
      throw new Error(`Email send failed: ${error.message}`);
    }
  }
}

export default EmailProviderAdapter;
