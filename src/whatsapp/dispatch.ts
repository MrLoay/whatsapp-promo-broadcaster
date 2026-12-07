import { config } from '../config';
import { sendTextMessage } from './webjs-client';
import { renderTemplateBody } from './render';
import { getTemplateVariants, type MessageTemplate } from '../services/templates';

export interface DispatchResult {
  id: string;
  dryRun: boolean;
  /** 1-based message tab that was sent, when the template has several. */
  variant?: number;
}

/**
 * Sends a campaign message via whatsapp-web.js. The official Meta Cloud API
 * path will come back once a WABA is approved -- see SETUP_META.md.
 */
export async function sendCampaignMessage(
  owner: string,
  toPhoneE164: string,
  template: MessageTemplate,
  variableValues: string[],
  variantIndex?: number
): Promise<DispatchResult> {
  // Variants: each recipient gets ONE message, with that message's own image (falling back to the
  // template's shared image when the variant has none). The campaign runner passes variantIndex so
  // the messages rotate evenly (contact 1 -> Message 1, contact 2 -> Message 2, ...); without it, random.
  const variants = getTemplateVariants(template);
  if (variants.length > 0) {
    const idx = variantIndex !== undefined && variantIndex >= 0
      ? variantIndex % variants.length
      : Math.floor(Math.random() * variants.length);
    const v = variants[idx];
    const mediaPath = v.media_path || template.media_path;
    const mime = v.media_path ? v.media_mime_type ?? undefined : template.media_mime_type;
    if (!v.body && !mediaPath) throw new Error(`Template "${template.name}" has an empty message variant`);
    const text = v.body ? renderTemplateBody(v.body, variableValues) : '';
    const result = await sendTextMessage(owner, toPhoneE164, text, mediaPath ?? undefined, mime);
    return { id: result.id, dryRun: config.dryRun, variant: idx + 1 };
  }

  if (!template.body_text && !template.media_path) {
    throw new Error(`Template "${template.name}" has no bodyText and no media set`);
  }
  const text = template.body_text ? renderTemplateBody(template.body_text, variableValues) : '';
  const result = await sendTextMessage(owner, toPhoneE164, text, template.media_path, template.media_mime_type);
  return { id: result.id, dryRun: config.dryRun };
}
