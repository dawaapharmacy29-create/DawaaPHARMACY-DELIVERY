// Preserve leading zeros and support both Arabic numeric keyboards.
export function normalizePin(value: string) {
  return value.trim().replace(/[٠-٩۰-۹]/g, digit => String(digit.charCodeAt(0) & 15))
}

export function pinInput(value: string) {
  return normalizePin(value).replace(/\D/g, '')
}

export function friendlyRiderError(result: { error?: string; message?: string } | null) {
  if (!result) return 'تعذر الاتصال بخدمة الدخول. راجع الإنترنت وحاول مرة أخرى.'
  const messages: Record<string, string> = {
    username_not_found: 'اسم الدخول غير موجود. راجع الاسم مع الإدارة.',
    account_not_found: 'الحساب غير مفعّل. تواصل مع الإدارة.',
    account_inactive: 'الحساب موقوف. تواصل مع الإدارة لتفعيله.',
    rider_inactive: 'ملف الدليفري غير نشط أو غير مربوط بالحساب. تواصل مع الإدارة.',
    wrong_pin: 'الرقم السري غير صحيح. لو نسيته اطلب من الإدارة تعيين رقم جديد.',
    account_locked: 'الحساب مقفول مؤقتًا. حاول بعد شوية.',
    pin_disabled: 'الرقم السري غير مفعّل. تواصل مع الإدارة.',
    device_not_approved: 'الحساب مربوط بجهاز آخر. اطلب من الإدارة اعتماد هذا الجهاز.',
    device_required: 'تعذر التعرّف على الجهاز. افتح التطبيق في المتصفح المعتاد.',
  }
  return messages[result.error || ''] || result.message || 'تعذر تسجيل الدخول. حاول مرة أخرى.'
}
