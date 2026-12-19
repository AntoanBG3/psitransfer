const debug = require('debug')('psitransfer:plugin:file-uploaded-webook');
const axios = require('axios');
const events = require('../lib/events');

module.exports = function setupFileUploadedWebhook(eventBus, app, config, db) {
  debug('Setup plugin');
  if (!config.fileUploadedWebhook) {
    debug('No fileUploadedWebhook configured. Plugin disabled.');
    return;
  }

  function downloadWebook({ metadata }) {
    debug('Trigger: ' + config.fileUploadedWebhook);
    const safeMetadata = metadata ? { ...metadata } : metadata;
    if (safeMetadata && safeMetadata.password) {
      safeMetadata._password = true;
      delete safeMetadata.password;
    }
    const started = Date.now();
    axios.post(config.fileUploadedWebhook, {
      metadata: safeMetadata,
      date: Date.now()
    }).catch(err => events.webhookFailed('file_uploaded', err, started));
  }

  eventBus.on('fileUploaded', downloadWebook);
}
