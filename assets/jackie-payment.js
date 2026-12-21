(() => {
  // Jackie Jacket style payment: PhonePe / Paytm / Scan QR with a unique
  // 5-digit note, server auto-verify, Meta Purchase on verified SUCCESS.
  const STORE_KEY = 'skmeesho_pending_payment';
  let polling = null;
  let activePayment = null;

  function cookie(name) {
    const match = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return match ? decodeURIComponent(match[1]) : '';
  }

  function readCartAndCustomer() {
    let cart = [];
    let customer = {};
    try {
      cart = JSON.parse(localStorage.getItem('nexshop_cart') || '[]');
      customer = JSON.parse(sessionStorage.getItem('address') || '{}');
    } catch (_) {
      throw new Error('Your cart details could not be read. Please try again.');
    }
    const items = cart.map(({ id, qty }) => ({ id, qty })).filter((i) => i.id && i.qty);
    return { items, customer };
  }

  function fingerprint(items, customer) {
    return JSON.stringify({ items, phone: String(customer.mobile || customer.phone || '') });
  }

  let chosenMethod = 'phonepe';
  document.addEventListener('click', (event) => {
    const rowText = (event.target.textContent || '').trim().toLowerCase();
    if (rowText === 'paytm') chosenMethod = 'paytm';
    else if (rowText === 'phonepe') chosenMethod = 'phonepe';
    else if (rowText.includes('scan qr')) {
      // Bundle's Scan QR opens a hardcoded-UPI modal; block it and open
      // our QR (environment PAYTM_UPI_ID + amount + 5-digit note).
      chosenMethod = 'qr';
      event.preventDefault();
      event.stopImmediatePropagation();
      pay();
    }
    else if (rowText === 'g pay' || rowText === 'bhim upi' || rowText === 'whatsapp pay') chosenMethod = 'upi';
  }, true);

  function selectedMethod() {
    const selected = document.querySelector('.pm-method-selected, .pm-method-row.pm-selected');
    const text = (selected ? selected.textContent : chosenMethod).toLowerCase();
    if (text.includes('paytm')) return 'paytm';
    if (text.includes('qr')) return 'qr';
    if (text.includes('gpay') || text.includes('google') || text.includes('upi')) return 'upi';
    return 'phonepe'; // default, same as Jackie
  }

  function savePending(payment, fp) {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({ ...payment, fingerprint: fp, savedAt: Date.now() }));
    } catch (_) {}
  }

  function loadPending() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (saved && saved.txnid && saved.paymentToken && Date.now() < (saved.expiresAt || 0)) return saved;
    } catch (_) {}
    return null;
  }

  function clearPending() {
    try { localStorage.removeItem(STORE_KEY); } catch (_) {}
  }

  async function initiate(items, customer) {
    const response = await fetch('/api/initiate-payment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items,
        customer,
        fbc: cookie('_fbc'),
        fbp: cookie('_fbp'),
      }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.success) throw new Error(result.error || 'Unable to start payment.');
    return result;
  }

  function showQr(payment) {
    let overlay = document.getElementById('skmeesho-qr-overlay');
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'skmeesho-qr-overlay';
      overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.55);z-index:99999;display:grid;place-items:center;padding:16px';
      overlay.innerHTML =
        '<div style="background:#fff;border-radius:14px;padding:22px;text-align:center;max-width:340px;width:100%;font-family:Arial,sans-serif">' +
        '<h3 style="margin:0 0 6px">Scan to Pay</h3>' +
        '<p style="margin:0 0 12px;color:#555;font-size:14px">Use PhonePe, Paytm or any UPI app</p>' +
        '<img id="skmeesho-qr-img" alt="UPI payment QR code" style="width:240px;height:240px;display:block;margin:0 auto">' +
        '<p id="skmeesho-qr-amount" style="font-weight:700;font-size:18px;margin:12px 0 2px"></p>' +
        '<p id="skmeesho-qr-note" style="color:#555;font-size:13px;margin:0 0 14px"></p>' +
        '<p style="color:#555;font-size:13px;margin:0 0 14px">This page will confirm automatically after payment. Please do not pay again.</p>' +
        '<button id="skmeesho-qr-close" style="border:0;border-radius:8px;padding:11px 22px;background:#9f2089;color:#fff;font-weight:700;cursor:pointer">Close</button>' +
        '</div>';
      document.body.appendChild(overlay);
      overlay.querySelector('#skmeesho-qr-close').addEventListener('click', () => { overlay.style.display = 'none'; });
    }
    overlay.querySelector('#skmeesho-qr-img').src = payment.qrCodeUrl;
    overlay.querySelector('#skmeesho-qr-amount').textContent = '₹' + payment.amount;
    overlay.querySelector('#skmeesho-qr-note').textContent = 'Note: ' + payment.txnid;
    overlay.style.display = 'grid';
  }

  function setButton(button, text, disabled) {
    if (!button) return;
    if (text) button.textContent = text;
    button.disabled = Boolean(disabled);
  }

  function startPolling(payment, button, previousText) {
    activePayment = payment;
    if (polling) clearInterval(polling);
    const check = async () => {
      try {
        const response = await fetch('/api/verify-payment', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ txnid: payment.txnid, paymentToken: payment.paymentToken }),
        });
        const result = await response.json().catch(() => ({}));
        if (result.status === 'paid') {
          clearInterval(polling);
          polling = null;
          clearPending();
          window.location.assign(
            '/success.html?amount=' + encodeURIComponent(result.amount || payment.amount) +
            '&event_id=' + encodeURIComponent(result.eventId || payment.txnid)
          );
          return;
        }
        if (result.code === 'ORDER_EXPIRED') {
          clearInterval(polling);
          polling = null;
          clearPending();
          setButton(button, previousText, false);
          alert(result.error || 'Payment reference has expired. Contact support if you have already paid.');
        }
      } catch (_) {
        // Keep polling; a network blip must not stop confirmation.
      }
    };
    check();
    polling = setInterval(check, 2000);
    // Stop polling after expiry.
    setTimeout(() => {
      if (polling) { clearInterval(polling); polling = null; }
      setButton(button, previousText, false);
    }, Math.max(0, (payment.expiresAt || Date.now()) - Date.now()));
  }

  async function pay(button) {
    const previousText = button ? button.textContent : '';
    try {
      const { items, customer } = readCartAndCustomer();
      if (!items.length) return alert('Your cart is empty.');
      const fp = fingerprint(items, customer);
      setButton(button, 'Opening payment…', true);

      let payment = loadPending();
      if (!payment || payment.fingerprint !== fp) {
        payment = await initiate(items, customer);
        savePending(payment, fp);
      }

      const method = selectedMethod();
      startPolling(payment, button, previousText);
      setButton(button, 'Waiting for confirmation…', true);

      if (method === 'qr') {
        showQr(payment);
      } else {
        const intent = method === 'paytm' ? payment.paytmIntent
          : method === 'upi' ? payment.upiUrl
          : payment.phonepeIntent;
        window.location.assign(intent);
      }
    } catch (error) {
      alert(error.message || 'Unable to start payment. Please try again.');
      setButton(button, previousText, false);
    }
  }

  // Bundle address form calls window.startCashfreeCheckout; route it here.
  window.startCashfreeCheckout = pay;

  document.addEventListener('click', (event) => {
    let button = event.target.closest('.pm-pay-btn');
    if (!button) {
      const el = event.target.closest('button');
      if (el && el.textContent.trim() === 'PayNow') button = el;
    }
    if (!button) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    pay(button);
  }, true);


  // Only PhonePe, Paytm and Scan QR stay visible (Jackie style).
  function hideOtherMethods() {
    if (location.pathname !== '/payment') return;
    const hideLabels = ['G Pay', 'BHIM UPI', 'WhatsApp Pay'];
    document.querySelectorAll('div, span, label').forEach((el) => {
      if (el.children.length || !hideLabels.includes(el.textContent.trim())) return;
      let row = el;
      for (let i = 0; i < 5 && row.parentElement; i++) {
        const parent = row.parentElement;
        if (parent.querySelectorAll('*').length > 12) break;
        if (!hideLabels.some((l) => parent.textContent.includes(l))) break;
        if (parent.textContent.includes('PhonePe') || parent.textContent.includes('Paytm')) break;
        row = parent;
      }
      row.style.display = 'none';
    });
  }

  // User returned from the payment app: resume confirmation automatically.
  function resumeIfPending() {
    if (location.pathname !== '/payment' || activePayment) return;
    const payment = loadPending();
    if (!payment) return;
    const button = document.querySelector('.pm-pay-btn');
    startPolling(payment, button, button ? button.textContent : '');
    if (button) setButton(button, 'Waiting for confirmation…', true);
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) resumeIfPending();
  });
  new MutationObserver(() => { hideOtherMethods(); resumeIfPending(); }).observe(document.documentElement, { childList: true, subtree: true });
  hideOtherMethods();
  resumeIfPending();
})();
