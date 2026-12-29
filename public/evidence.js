(() => {
  // The link fragment stays out of HTTP logs and is never stored in the browser.
  let token = location.hash.slice(1);
  history.replaceState(null, '', location.pathname);
  const byId = id => document.getElementById(id);
  const form = byId('form'), file = byId('file'), permit = byId('permit');
  const send = byId('submit'), preview = byId('preview'), notice = byId('notice');
  let photo, url;
  function message(text, error = false) {
    notice.classList.toggle('error', error);
    notice.textContent = text;
  }
  function clearPreview() {
    if (url) URL.revokeObjectURL(url);
    photo = url = undefined;
    preview.hidden = true;
    preview.removeAttribute('src');
    permit.checked = false;
    send.disabled = true;
    byId('pick-label').textContent = 'Choose a photo';
  }
  function finish(success) {
    clearPreview();
    token = '';
    file.value = '';
    form.hidden = true;
    document.querySelector('h1').textContent = success ? 'Photo received' : 'Link unavailable';
    document.querySelector('p').hidden = true;
    message(success ? 'Your photo is ready for review. You can close this page.' :
      'Please ask the repair team for a new upload link.', !success);
  }
  if (!/^[-_a-zA-Z0-9]{43}$/.test(token)) return finish(false);
  form.hidden = false;
  file.addEventListener('change', () => {
    clearPreview();
    message('');
    const next = file.files[0];
    if (!next) return;
    if (!['image/jpeg','image/png','image/webp'].includes(next.type) || next.size > 5242880 || !next.size)
      return message('Choose a JPEG, PNG or WebP image up to 5 MB.', true);
    const current = url = URL.createObjectURL(next);
    preview.src = current;
    preview.decode().then(() => {
      if (current !== url) return;
      if (preview.naturalWidth * preview.naturalHeight > 20000000 || Math.max(preview.naturalWidth, preview.naturalHeight) > 10000) {
        clearPreview();
        return message('Choose a smaller image, up to 20 megapixels.', true);
      }
      preview.hidden = false;
      photo = next;
      byId('pick-label').textContent = 'Change photo';
      send.disabled = !permit.checked;
    }).catch(() => {
      if (current !== url) return;
      clearPreview();
      message('Cannot open this image. Please choose another.', true);
    });
  });
  permit.addEventListener('change', () => { send.disabled = !photo || !permit.checked; });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!photo || !permit.checked || send.disabled) return;
    send.disabled = file.disabled = permit.disabled = true;
    message('Sending photo…');
    try {
      const response = await fetch('/api/evidence', {
        method: 'POST', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(40000),
        headers: {'Content-Type': photo.type, 'X-Upload-Token': token}, body: photo
      });
      if (response.status === 201) return finish(true);
      if (response.status === 410) return finish(false);
      if (response.status === 429) message('Photo service is busy. Please try again in a minute.', true);
      else if ([400,413,415,422].includes(response.status)) {
        clearPreview();
        message('Please choose another still photo within the size limits.', true);
      } else message('Unable to send. Check your link and try again.', true);
    } catch {
      message('We could not confirm delivery. Check with the repair team before retrying.', true);
    } finally {
      file.disabled = permit.disabled = false;
      send.disabled = !photo || !permit.checked;
    }
  });
})();
