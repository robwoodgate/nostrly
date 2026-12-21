declare const nostrly_ajax: {
  ajax_url: string;
  nonce: string;
};

export type WpAjaxResponse<T = any> = { success: boolean; data: T };

/**
 * Posts to a WordPress AJAX action, adding our nonce.
 *
 * Cached pages can hold another session's nonce: a rejection carries a fresh
 * one, which is kept for later calls and used to retry once.
 */
export async function wpPost<T = any>(
  data: Record<string, unknown>,
): Promise<WpAjaxResponse<T>> {
  const send = (): JQuery.jqXHR =>
    jQuery.ajax({
      url: nostrly_ajax.ajax_url,
      method: "POST",
      data: { ...data, nonce: nostrly_ajax.nonce },
      dataType: "json",
    });
  const res = await send();
  if (res.success || !res.data?.nonce) return res;
  nostrly_ajax.nonce = res.data.nonce;
  return send();
}
