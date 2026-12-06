import Vue from 'vue';

function readInviteParam() {
  try {
    return new URLSearchParams(document.location.search).get('invite') || null;
  } catch (e) {
    return null;
  }
}

export default {
  namespaced: true,

  state: {
    uploadPassRequired: false,
    uploadPass: null,
    inviteToken: readInviteParam(),
    inviteInvalid: false,
  },

  mutations: {
    SET(state, val) {
      for (let k in val) {
        Vue.set(state, k, val[k]);
      }
    }
  },

  actions: {
    fetch({commit, state}) {
      // wizard: before a password is entered the answer is already in the page (upload.pug)
      const preload = window.PSITRANSFER_PRELOAD;
      if (preload && !state.uploadPass) {
        if (preload.config) {
          commit('SET', preload.config);
          commit('upload/RETENTION', preload.config.defaultRetention, {root:true});
          return Promise.resolve();
        }
        if (preload.uploadPassRequired && !state.inviteToken) {
          commit('SET', {uploadPassRequired: true, uploadPass: null});
          const e = new Error('Password required');
          e.code = "PWDREQ";
          return Promise.reject(e);
        }
      }
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', 'config.json');
        if (state.uploadPass) xhr.setRequestHeader('x-passwd', state.uploadPass);
        else if (state.inviteToken) xhr.setRequestHeader('x-invite-token', state.inviteToken);
        xhr.onload = () => {
          if(xhr.status === 200) {
            try {
              const conf = JSON.parse(xhr.responseText);
              commit('SET', { ...conf, inviteInvalid: false });
              commit('upload/RETENTION', conf.defaultRetention, {root:true});
            }
            catch(e) {
              commit('ERROR', `Config parse Error: ${e.message}`, {root: true});
            }
          }
          else if (xhr.status === 401 || xhr.status === 403) {
            const hadInvite = !!state.inviteToken;
            commit('SET', {
              uploadPassRequired: true,
              uploadPass: null,
              inviteToken: null,
              inviteInvalid: hadInvite,
            });
            const e = new Error('Password required');
            e.code = "PWDREQ";
            reject(e);
            return;
          }
          else {
            commit('ERROR', `Config load error: ${xhr.status} ${xhr.statusText}`, {root: true});
          }
          resolve();
        };
        xhr.onerror = () => {
          commit('ERROR', 'Config load error: network failure', {root: true});
          resolve();
        };
        xhr.send();
      });
    }
  }
}
