/**
 * OTP delivery adapter. Console delivery is available only when explicitly
 * selected for local development. WhatsApp Cloud API sends an approved
 * Authentication template; credentials remain server-side environment values.
 */
export function createOtpDelivery({config, fetchImpl = fetch, logger = console} = {}) {
  return async function deliverOtp({mobile,purpose,otp,ttlMinutes}) {
    if (config.otpDelivery === 'console') {
      if (config.nodeEnv === 'production') {
        throw Object.assign(new Error('Console OTP delivery is disabled in production. Set OTP_DELIVERY=whatsapp and configure the WhatsApp Cloud API credentials.'), { status: 503 });
      }
      logger.info([
        '',
        '============================================================',
        '[CHAMPDANI eSPORTS] TEMPORARY CONSOLE OTP',
        `Purpose: ${purpose}`,
        `Mobile: ${mobile}`,
        `OTP: ${otp}`,
        `Expires in: ${ttlMinutes} minutes`,
        'Do not use console delivery in production.',
        '============================================================',
        ''
      ].join('\\n'));
      return {channel:'console'};
    }

    if (config.otpDelivery === 'whatsapp') {
      const {whatsappPhoneNumberId,whatsappAccessToken,whatsappOtpTemplateName,whatsappOtpLanguageCode,whatsappGraphApiVersion} = config;
      if (!whatsappPhoneNumberId || !whatsappAccessToken || !whatsappOtpTemplateName) {
        throw Object.assign(new Error('WhatsApp OTP is not configured. Add the WhatsApp Cloud API Phone Number ID, permanent access token and approved OTP template name.'),{status:503});
      }
      const version = String(whatsappGraphApiVersion || 'v23.0').replace(/^v?/,'v');
      const url = `https://graph.facebook.com/${version}/${encodeURIComponent(whatsappPhoneNumberId)}/messages`;
      const payload = {
        messaging_product:'whatsapp',
        recipient_type:'individual',
        to:(String(mobile).startsWith('+') ? String(mobile).slice(1) : String(mobile)),
        type:'template',
        template:{
          name:whatsappOtpTemplateName,
          language:{code:whatsappOtpLanguageCode || 'en'},
          components:[
            {type:'body',parameters:[{type:'text',text:String(otp)}]},
            // Authentication templates (copy-code / one-tap) take the code as the URL-button text
            // parameter. `copy_code` + `payload` is the Marketing/Utility coupon-code format.
            {type:'button',sub_type:'url',index:'0',parameters:[{type:'text',text:String(otp)}]}
          ]
        }
      };
      let response;
      try {
        response = await fetchImpl(url,{
          method:'POST',
          headers:{'content-type':'application/json','authorization':`Bearer ${whatsappAccessToken}`},
          body:JSON.stringify(payload)
        });
      } catch {
        throw Object.assign(new Error('Could not connect to WhatsApp to deliver the OTP. Please try again.'),{status:502});
      }
      let data = {};
      try { data = await response.json(); } catch { /* handled as provider failure below */ }
      if (!response.ok || data.error) {
        // Never expose access tokens, OTPs or raw provider payloads to the client.
        logger.error?.('[CHAMPDANI eSPORTS] WhatsApp OTP delivery failed:', { httpStatus: response.status, template: whatsappOtpTemplateName, language: whatsappOtpLanguageCode, code: data?.error?.code || null, subcode: data?.error?.error_subcode || null, message: data?.error?.message || 'Unknown WhatsApp API error', fbtraceId: data?.error?.fbtrace_id || null });
        throw Object.assign(new Error('WhatsApp could not deliver the OTP. Please check the WhatsApp template, number registration and API credentials.'),{status:502});
      }
      return {channel:'whatsapp',messageId:data?.messages?.[0]?.id || null};
    }

    if (config.otpDelivery === 'sms') {
      if(!config.smsApiUrl||!config.smsApiKey){
        throw Object.assign(new Error('SMS delivery is not configured.'),{status:503});
      }
      const response=await fetchImpl(config.smsApiUrl,{
        method:'POST',
        headers:{'content-type':'application/json','authorization':`Bearer ${config.smsApiKey}`},
        body:JSON.stringify({
          to:mobile,
          sender:config.smsSenderId,
          message:`Your CHAMPDANI eSPORTS verification code is ${otp}. Valid for ${ttlMinutes} minutes.`
        })
      });
      if(!response.ok)throw Object.assign(new Error('SMS provider could not deliver the OTP.'),{status:502});
      return {channel:'sms'};
    }

    throw Object.assign(new Error('OTP delivery is not configured. Set OTP_DELIVERY=whatsapp and configure WhatsApp Cloud API credentials.'),{status:503});
  };
}

