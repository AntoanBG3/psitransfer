import * as tus from "tus-js-client";
import { cleanLinkName, linkNameSid, isReservedLinkName, linkNameRetention } from "../../common/linkName.js";
import { disambiguateFileNames } from "../../common/fileNames.js";

export function humanFileSize(fileSizeInBytes) {
  let i = -1;
  const byteUnits = [' kB', ' MB', ' GB', ' TB', 'PB', 'EB', 'ZB', 'YB'];
  do {
    fileSizeInBytes = fileSizeInBytes / 1024;
    i++;
  }
  while (fileSizeInBytes > 1024);
  return Math.max(fileSizeInBytes, 0.01).toFixed(2) + byteUnits[i];
}

// Aim for short requests on slow links and fewer round trips on fast ones.
const MIN_CHUNK = 5000000;
const MAX_CHUNK = 50000000;
const CHUNK_SECONDS = 20;

let onOnlineHandler = null;
let onOnlineHandlerAttached = false;
// wizard: true while the upload button's link name check is on its way
let starting = false;
const activeUploads = new Set();
const retryTimers = new Set();
let uploadCancelled = false;

function randomSid() {
  try {
    const bytes = new Uint8Array(6); // 12 hex chars
    crypto.getRandomValues(bytes);
    return Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) {
    // Fallback: keep a stable shape without extra deps
    return Array.from({ length: 12 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
  }
}

// wizard: ?sid= in the address still sets the bucket id. One shaped like the random ids is
// used as it is, anything else fills the link name field.
function sidParam() {
  const match = document.location.search.match(/sid=([^&]+)/);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch (e) {
    return match[1];
  }
}

const param = sidParam();
const paramIsRandom = /^[0-9a-f]{12}$/.test(param);
const initialRandomSid = paramIsRandom ? param : randomSid();
const initialLinkName = paramIsRandom ? '' : cleanLinkName(param);

export default {
  namespaced: true,

  state: {
    retention: null,
    password: '',
    files: [],
    // wizard: a name for the link that can be said aloud; its bucket id replaces the random one
    linkName: initialLinkName,
    linkNameTaken: false,
    randomSid: initialRandomSid,
    sid: linkNameSid(initialLinkName) || initialRandomSid,
    deleteToken: '',
    uploadURI: (window.PSITRANSFER_UPLOAD_PATH || '/') + 'files',
  },

  getters: {
    shareUrl: state => {
      // the name keeps its hyphens in the link, the server leads it to the bucket
      return document.head.getElementsByTagName('base')[0].href
        + (state.linkName.replace(/-$/, '') || state.sid);
    },
    deleteUrl: state => {
      if (!state.deleteToken) return '';
      return document.head.getElementsByTagName('base')[0].href
        + 'delete/' + state.sid + '/' + state.deleteToken;
    },
    // what is sent with the files: the chosen retention, for a named link a day at most.
    // The choice itself is kept, so it is back when the name is removed.
    effectiveRetention: (state, getters, rootState) => {
      if (!state.linkName || !rootState.config.retentions) return state.retention;
      return linkNameRetention(rootState.config.retentions, state.retention);
    },
    // a named link can be guessed, so the server only takes it with a password
    passwordRequired: (state, getters, rootState) => {
      return !!(rootState.config.requireBucketPassword || state.linkName);
    },
    linkNameError: (state, getters, rootState) => {
      if (!state.linkName) return false;
      if (isReservedLinkName(state.linkName)) return rootState.lang.linkNameReserved;
      if (state.linkNameTaken) return rootState.lang.linkNameTaken;
      return false;
    },
    percentUploaded: (state, getters) => {
      return Math.min(
        Math.round(getters.bytesUploaded / getters.bucketSize * 100), 100);
    },
    bytesUploaded: state => state.files.reduce((sum, file) => sum + file.progress.bytesUploaded, 0),
    bucketSize: state => {
      return state.files.reduce((sum, file) => sum + file._File.size, 0);
    },
    bucketSizeError: (state, getters, rootState) => {
      const maxBucketSize = rootState.config && rootState.config.maxBucketSize;
      if(!maxBucketSize) return false;
      if(getters.bucketSize > maxBucketSize) {
        return rootState.lang.bucketSizeExceed
          .replace('%%', humanFileSize(getters.bucketSize))
          .replace('%%', humanFileSize(maxBucketSize));
      }
      return false;
    }
  },

  mutations: {
    RETENTION(state, seconds) {
      state.retention = seconds;
    },
    PASSWORD(state, pwd) {
      state.password = pwd;
    },
    LINK_NAME(state, name) {
      state.linkName = cleanLinkName(name);
      state.linkNameTaken = false;
      state.sid = linkNameSid(state.linkName) || state.randomSid;
    },
    LINK_NAME_TAKEN(state) {
      state.linkNameTaken = true;
    },
    ADD_FILE(state, file) {
      state.files.splice(0, 0, file);
    },
    REMOVE_FILE(state, file) {
      let index = state.files.indexOf(file);
      if (index > -1) state.files.splice(index, 1);
    },
    UPDATE_FILE(state, payload) {
      for (let k in payload.data) {
        payload.file[k] = payload.data[k];
      }
    },
    SET_DELETE_TOKEN(state, token) {
      state.deleteToken = token || '';
    },
    NEW_SESSION(state) {
      state.password = '';
      state.files.splice(0, state.files.length);
      state.linkName = '';
      state.linkNameTaken = false;
      state.deleteToken = '';
      state.sid = state.randomSid = randomSid();
    },
  },

  actions: {
    addFiles({ commit, state, rootState }, files) {
      if (state.disabled) return;
      const resolvedNames = disambiguateFileNames(
        state.files.map(f => f.name),
        files
      );
      for (let i = 0; i < files.length; i++) {
        let error = false;
        const { maxFileSize } = rootState.config;
        if (maxFileSize && files[i].size > maxFileSize) {
          error = rootState.lang.fileSizeExceed
            .replace('%%', humanFileSize(files[i].size))
            .replace('%%', humanFileSize(maxFileSize))
        }
        // wrap, don't change the HTML5-File-API object
        commit('ADD_FILE', {
          _File: files[i],
          name: resolvedNames[i] || files[i].name,
          comment: '',
          progress: { percentage: 0, humanSize: 0, bytesUploaded: 0 },
          uploaded: false,
          error,
          humanSize: humanFileSize(files[i].size),
          _retryDelay: 500,
          _retries: 0
        });
      }
    },

    removeFile({commit, state}, file) {
      commit('REMOVE_FILE', file);
    },

    cancel({ commit, state }) {
      uploadCancelled = true;
      for (const upload of activeUploads) {
        try { upload.abort(); } catch (e) {}
      }
      activeUploads.clear();
      for (const tid of retryTimers) {
        clearTimeout(tid);
      }
      retryTimers.clear();
      if (onOnlineHandlerAttached && onOnlineHandler) {
        window.removeEventListener('online', onOnlineHandler);
        onOnlineHandlerAttached = false;
      }
      state.files.forEach(file => {
        if (!file.uploaded) {
          commit('UPDATE_FILE', {
            file,
            data: {
              error: '',
              progress: { percentage: 0, humanSize: 0, bytesUploaded: 0 },
            }
          });
        }
      });
      commit('ERROR', '', { root: true });
      commit('STATE', 'new', { root: true });
    },

    // wizard: the upload button. A link name is checked first, so a name somebody else
    // has is reported while it can still be changed (404: no such bucket).
    async start({ commit, dispatch, state }) {
      // a second click while the name is being checked must not start the upload twice
      if (starting) return;
      if (state.linkName) {
        starting = true;
        const res = await fetch(state.sid + '.json').catch(() => null);
        starting = false;
        if (res && res.status !== 404) return commit('LINK_NAME_TAKEN');
      }
      return dispatch('upload');
    },

    upload({ commit, dispatch, state, getters, rootState }) {
      uploadCancelled = false;
      commit('STATE', 'uploading', { root: true });
      commit('ERROR', '', { root: true });

      if (onOnlineHandler === null) {
        onOnlineHandler = function() {
          onOnlineHandlerAttached = false;
          commit('ERROR', false, { root: true });
          dispatch('upload');
        }
      }
      if (onOnlineHandlerAttached) window.removeEventListener('online', onOnlineHandler);

      const authHeaders = {};
      if (rootState.config.uploadPass) authHeaders['x-passwd'] = rootState.config.uploadPass;
      else if (rootState.config.inviteToken) authHeaders['x-invite-token'] = rootState.config.inviteToken;

      // all files finished: lock the bucket on success, show the error otherwise
      const checkDone = async () => {
        if (uploadCancelled) return;
        if (!state.files.every(f => f.uploaded || f.error)) return;
        if (state.files.every(f => f.uploaded)) {
          try {
            const res = await fetch(state.uploadURI + '/' + state.sid + '?lock=yes', {
              method: 'PATCH',
              headers: authHeaders,
            });
            if (res.ok) return commit('STATE', 'uploaded', { root: true });
          } catch {
            // The files are already uploaded. Retry only the lock request.
          }
          commit('ERROR', 'Could not lock the bucket. Retry before sharing the link.', { root: true });
        } else {
          commit('ERROR', 'Upload failed.', { root: true });
        }
        commit('STATE', 'uploadError', { root: true });
      };

      if (state.files.length && state.files.every(f => f.uploaded)) return checkDone();

      // upload all files in parallel, skip the finished ones on retry
      state.files.forEach(async file => {
        if (file.uploaded) return;
        file.error = '';
        file._retries = 0;
        file._retryDelay = 500;

        const _File = file._File;
        const startTusUpload = () => {
          if (uploadCancelled) return;
          const tusUpload = new tus.Upload(_File, {
            uploadUrl: file._uploadUrl,
            metadata: {
              sid: state.sid,
              retention: getters.effectiveRetention,
              password: state.password,
              name: file.name,
              comment: file.comment,
              type: file._File.type
            },
            headers: authHeaders,
            parallelUploads: 1,
            chunkSize: file._chunkSize || MIN_CHUNK,
            // called on the options object, whose chunkSize tus reads for every chunk
            onChunkComplete(chunkSize) {
              const now = Date.now();
              const seconds = Math.max((now - file._chunkStart) / 1000, 0.001);
              file._chunkStart = now;
              const next = Math.round(chunkSize / seconds * CHUNK_SECONDS);
              this.chunkSize = file._chunkSize = Math.min(file._chunkLimit || MAX_CHUNK, Math.max(MIN_CHUNK, next));
            },
            endpoint: state.uploadURI,
            storeFingerprintForResuming: false,
            retryDelays: null,
            onAfterResponse: function(req, res) {
              // Remember uploadUrl for resuming and capture self-delete token
              if(req.getMethod() === 'POST'
                && req.getURL() === this.endpoint
                && res.getStatus() === 201
              ) {
                file._uploadUrl = res.getHeader('location');
                const delTok = res.getHeader('x-delete-token');
                if (delTok && !state.deleteToken) {
                  commit('SET_DELETE_TOKEN', delTok);
                }
              }
            },
            onError(error) {
              activeUploads.delete(tusUpload);
              if (uploadCancelled) return;
              let jsonResMessage = null;
              try {
                jsonResMessage = JSON.parse(error.originalResponse.getBody()).message;
              }
              catch (e) {
              }
              const status = error.originalResponse && error.originalResponse.getStatus();
              const oversizedChunk = status === 413 && error.originalRequest.getMethod() === 'PATCH'
                && file._chunkSize > MIN_CHUNK;
              // browser is offline
              if (!navigator.onLine) {
                commit('ERROR', 'You are offline. Your uploads will resume as soon as you are back online.', { root: true });
                if (!onOnlineHandlerAttached) {
                  onOnlineHandlerAttached = true;
                  // attach onOnline handler
                  window.addEventListener('online', onOnlineHandler);
                }
              }
              // Client Error
              else if (status >= 400 && status < 500 && !oversizedChunk) {
                commit('UPDATE_FILE', {
                  file, data: {
                    error: jsonResMessage || error.message || error.toString()
                  }
                });
                checkDone();
              }
              // Generic Error
              else {
                if (file._retries > 30) {
                  commit('UPDATE_FILE', {
                    file, data: {
                      error: jsonResMessage || error.message || error.toString()
                    }
                  });
                  checkDone();
                  return;
                }

                // the link may have slowed down (or a chunk hit Cloudflare's timeout): smaller chunks
                file._chunkSize = Math.max(MIN_CHUNK, Math.floor((file._chunkSize || MIN_CHUNK) / 2));
                if (oversizedChunk) file._chunkLimit = file._chunkSize;
                file._retryDelay = Math.min(file._retryDelay * 1.7, 10000);
                file._retries++;
                if (console) console.log(error.message || error.toString(), '; will retry in', file._retryDelay, 'ms');
                const tid = setTimeout(() => {
                  retryTimers.delete(tid);
                  if (!uploadCancelled) startTusUpload();
                }, file._retryDelay);
                retryTimers.add(tid);
              }
            },
            onProgress(bytesUploaded, bytesTotal) {
              if (uploadCancelled) return;
              // uploaded=total gets also emitted on error
              if (bytesUploaded === bytesTotal) return;

              file.error = '';
              file._retries = 0;
              file._retryDelay = 500;
              const percentage = Math.round(bytesUploaded / bytesTotal * 10000) / 100;
              commit('UPDATE_FILE', {
                file,
                data: { progress: { percentage, humanSize: humanFileSize(bytesUploaded), bytesUploaded } }
              });
            },
            onSuccess() {
              activeUploads.delete(tusUpload);
              if (uploadCancelled) return;
              commit('UPDATE_FILE', {
                file, data: {
                  uploaded: true,
                  progress: { percentage: 100, humanFileSize: file.humanSize, bytesUploaded: file._File.size }
                }
              });
              checkDone();
            }
          });
          activeUploads.add(tusUpload);
          file._chunkStart = Date.now();
          tusUpload.start();
        }
        startTusUpload();
      });
    }
  }

}
