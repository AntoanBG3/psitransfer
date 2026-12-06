<template lang="pug">
  .download-app
    a.btn.btn-sm.btn-info.btn-admin-refresh(@click='login()', title='Refresh', v-if="loggedIn")
      icon(name="sync-alt")

    .alert.alert-danger(v-show="error")
      strong
        icon.fa-fw(name="exclamation-triangle")
        |  {{ error }}
    form.well(v-if='!loggedIn', @submit.stop.prevent="login")
      h3 Password
      .form-group
        input.form-control(type='password', v-model='password', autofocus="")
      p.text-danger(v-show='passwordWrong')
        strong Access denied!
      |
      button.btn.btn-primary(type="submit", :disabled="!password")
        icon.fa-fw(name="sign-in-alt")
        |  login

    div.admin-content(v-if="loggedIn")
      .table-scroll
        table.table.table-hover.admin-buckets
          colgroup
            col.col-sid
            col.col-date
            col.col-date
            col.col-num
            col.col-date
            col.col-size
            col.col-actions
          thead
            tr
              th SID
              th Created
              th Downloaded
              th.text-right Downloads
              th Expire
              th.text-right Size
              th.text-right Actions
          tbody(v-if="Object.keys(db).length === 0")
            tr.empty-row
              td.text-muted(colspan="7") No active transfers.
          template(v-for="(bucket, sid) in db")
            tbody(:class="{expanded: expand===sid}")
              tr.bucket(
                tabindex="0",
                role="button",
                :aria-expanded="String(expand === sid)",
                @click="expandView(sid)",
                @keydown.enter.prevent="expandView(sid)",
                @keydown.space.prevent="expandView(sid)"
              )
                td.col-name
                  span.bucket-cell
                    span.bucket-toggle(aria-hidden="true") {{ expand === sid ? '▾' : '▸' }}
                    span.bucket-name(:title="sid") {{ sid }}
                    icon.bucket-key(name="key", v-if="sum[sid].password", title="Password protected")
                td {{ sum[sid].created | date }}
                td
                  template(v-if="sum[sid].lastDownload") {{ sum[sid].lastDownload | date}}
                  template(v-else="") -
                td.text-right {{ sum[sid].downloads }}
                td
                  template(v-if="typeof sum[sid].firstExpire === 'number'") {{ sum[sid].firstExpire | date }}
                  template(v-else)  {{ sum[sid].firstExpire }}
                td.text-right {{ humanFileSize(sum[sid].size) }}
                td.text-right(@click.stop, @keydown.stop)
                  span.btn-group
                    a.btn.btn-xs.btn-default(
                      href="#",
                      @click.prevent="copyText(bucketUrl(sid), sid)",
                      :title="copiedKey === sid ? 'Copied!' : 'Copy download link'"
                    )
                      icon(:name="copiedKey === sid ? 'check' : 'copy'")
                    a.btn.btn-xs.btn-default(
                      :href="bucketUrl(sid)",
                      target="_blank",
                      rel="noopener",
                      title="Open download page"
                    )
                      icon(name="external-link-alt")
                    a.btn.btn-xs.btn-danger(
                      href="#",
                      @click.prevent="deleteBucket(sid)",
                      title="Delete bucket"
                    )
                      icon(name="trash-alt")
            tbody.expanded(v-if="expand === sid")
              template(v-for="file in bucket")
                tr.file
                  td.file-name(:title="file.metadata.name") {{ file.metadata.name }}
                  td {{+file.metadata.createdAt | date}}
                  td
                    template(v-if="file.metadata.lastDownload") {{ +file.metadata.lastDownload | date}}
                    template(v-else="") -
                  td.text-right {{ +file.metadata.downloadCount || 0 }}
                  td
                    template(v-if="typeof file.expireDate === 'number'") {{ file.expireDate | date }}
                    template(v-else) {{ file.expireDate }}
                  td.text-right {{ humanFileSize(file.size) }}
                  td.text-right
                    span.btn-group(v-if="file.key")
                      a.btn.btn-xs.btn-default(
                        :href="fileUrl(sid, file.key)",
                        title="Download file"
                      )
                        icon(name="download")
                      a.btn.btn-xs.btn-danger(
                        href="#",
                        @click.prevent="deleteFile(sid, file.key, file.metadata.name)",
                        title="Delete file"
                      )
                        icon(name="trash-alt")
          tfoot
            tr
              td(colspan="4")
              td.text-right(colspan="3") Sum: {{ humanFileSize(sizeSum) }}

      .panel.panel-default
        .panel-heading
          strong
            icon.fa-fw(name="link")
            |  Upload Invites
        .panel-body
          form.form-inline(@submit.prevent="createInvite")
            .form-group.invite-label
              label(for="inviteLabel") Label
              input#inviteLabel.form-control.input-sm(type="text", v-model="newInvite.label", placeholder="Optional")
            .form-group.invite-expires
              label(for="inviteExpires") Expires
              select#inviteExpires.form-control.input-sm(v-model.number="newInvite.expiresIn")
                option(:value="3600") 1 Hour
                option(:value="86400") 1 Day
                option(:value="604800") 1 Week
                option(:value="2592000") 30 Days
            .form-group.invite-uses
              label(for="inviteMaxUses") Max uses
              input#inviteMaxUses.form-control.input-sm(type="number", min="1", max="100", v-model.number="newInvite.maxUses")
            button.btn.btn-sm.btn-primary(type="submit")
              icon.fa-fw(name="plus")
              |  Create invite
          .table-scroll(v-if="invites.length")
            table.table.table-condensed.admin-invites
              colgroup
                col.col-invite-label
                col.col-invite-uses
                col.col-date
                col.col-invite-link
                col.col-invite-actions
              thead
                tr
                  th Label
                  th Uses
                  th Expires
                  th Link
                  th.text-right Actions
              tbody
                tr(v-for="inv in invites", :key="inv.token")
                  td.col-truncate(:title="inv.label || ''") {{ inv.label || '-' }}
                  td {{ inv.uses }} / {{ inv.maxUses }}
                  td {{ inv.expiresAt | date }}
                  td.invite-url(:title="inviteFullUrl(inv)")
                    code {{ inviteFullUrl(inv) }}
                  td.text-right
                    span.btn-group
                      a.btn.btn-xs.btn-default(
                        href="#",
                        @click.prevent="copyText(inviteFullUrl(inv), inv.token)",
                        :title="copiedKey === inv.token ? 'Copied!' : 'Copy invite link'"
                      )
                        icon(:name="copiedKey === inv.token ? 'check' : 'copy'")
                      a.btn.btn-xs.btn-danger(
                        href="#",
                        @click.prevent="revokeInvite(inv.token)",
                        title="Revoke invite"
                      )
                        icon(name="trash-alt")
          p.text-muted(v-else) No active upload invites.

</template>


<script>
  import 'vue-awesome/icons/exclamation-triangle';
  import 'vue-awesome/icons/sync-alt';
  import 'vue-awesome/icons/sign-in-alt';
  import 'vue-awesome/icons/key';
  import 'vue-awesome/icons/copy';
  import 'vue-awesome/icons/check';
  import 'vue-awesome/icons/external-link-alt';
  import 'vue-awesome/icons/trash-alt';
  import 'vue-awesome/icons/download';
  import 'vue-awesome/icons/link';
  import 'vue-awesome/icons/plus';


  export default {
    name: 'app',

    data () {
      return {
        db: {},
        sum: {},
        invites: [],
        newInvite: {
          label: '',
          expiresIn: 86400,
          maxUses: 1,
        },
        loggedIn: false,
        password: '',
        error: '',
        passwordWrong: false,
        expand: false,
        sizeSum: 0,
        copiedKey: null,
      }
    },

    methods: {
      expandView(sid) {
        if(this.expand === sid) return this.expand = false;
        this.expand = sid;
      },

      bucketUrl(sid) {
        return this.$root.baseURI + sid;
      },

      fileUrl(sid, key) {
        return this.$root.baseURI + 'files/' + sid + '++' + key;
      },

      inviteFullUrl(inv) {
        const origin = document.location.origin || '';
        return origin + inv.url;
      },

      copyText(text, key) {
        const done = () => {
          this.copiedKey = key;
          setTimeout(() => {
            if (this.copiedKey === key) this.copiedKey = null;
          }, 1500);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(done).catch(() => {});
        } else {
          const el = document.createElement('textarea');
          el.value = text;
          el.style.position = 'fixed';
          el.style.opacity = '0';
          document.body.appendChild(el);
          el.select();
          try { document.execCommand('copy'); done(); } catch (e) {}
          document.body.removeChild(el);
        }
      },

      login() {
        if(!this.password) return;
        const xhr = new XMLHttpRequest();
        xhr.open('GET', 'admin/data.json');
        xhr.setRequestHeader("x-passwd", this.password);
        xhr.onload = () => {
          if(xhr.status === 200) {
            try {
              this.db = JSON.parse(xhr.responseText);
              this.loggedIn = true;
              this.error = '';
              this.passwordWrong = false;
              this.expandDb();
              this.fetchInvites();
            }
            catch(e) {
              this.error = e.toString();
            }
          } else {
            if(xhr.status === 403) this.passwordWrong = true;
            else this.error = `${xhr.status} ${xhr.statusText}: ${xhr.responseText}`;
          }
        };
        xhr.onerror = () => {
          this.error = 'Network error: failed to reach server.';
        };
        xhr.send();
      },

      deleteBucket(sid) {
        if (!confirm(`Delete bucket ${sid} and all its files?`)) return;
        const xhr = new XMLHttpRequest();
        xhr.open('DELETE', 'admin/' + encodeURIComponent(sid));
        xhr.setRequestHeader('x-passwd', this.password);
        xhr.onload = () => {
          if (xhr.status === 204 || xhr.status === 404) {
            if (this.expand === sid) this.expand = false;
            this.login();
          } else {
            this.error = `${xhr.status} ${xhr.statusText}: ${xhr.responseText}`;
          }
        };
        xhr.onerror = () => {
          this.error = 'Network error: failed to delete bucket.';
        };
        xhr.send();
      },

      deleteFile(sid, key, name) {
        if (!confirm(`Delete file "${name || key}"?`)) return;
        const xhr = new XMLHttpRequest();
        xhr.open('DELETE', 'admin/' + encodeURIComponent(sid) + '/' + encodeURIComponent(key));
        xhr.setRequestHeader('x-passwd', this.password);
        xhr.onload = () => {
          if (xhr.status === 204 || xhr.status === 404) {
            this.login();
          } else {
            this.error = `${xhr.status} ${xhr.statusText}: ${xhr.responseText}`;
          }
        };
        xhr.onerror = () => {
          this.error = 'Network error: failed to delete file.';
        };
        xhr.send();
      },

      fetchInvites() {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', 'invites');
        xhr.setRequestHeader('x-passwd', this.password);
        xhr.onload = () => {
          if (xhr.status === 200) {
            try {
              this.invites = JSON.parse(xhr.responseText);
            } catch (e) {
              this.error = e.toString();
            }
          } else if (xhr.status !== 404) {
            this.error = `${xhr.status} ${xhr.statusText}: ${xhr.responseText}`;
          }
        };
        xhr.onerror = () => {
          this.error = 'Network error: failed to load invites.';
        };
        xhr.send();
      },

      createInvite() {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', 'invites');
        xhr.setRequestHeader('x-passwd', this.password);
        xhr.setRequestHeader('Content-Type', 'application/json');
        xhr.onload = () => {
          if (xhr.status === 201) {
            this.newInvite.label = '';
            this.error = '';
            this.fetchInvites();
          } else {
            this.error = `${xhr.status} ${xhr.statusText}: ${xhr.responseText}`;
          }
        };
        xhr.onerror = () => {
          this.error = 'Network error: failed to create invite.';
        };
        xhr.send(JSON.stringify(this.newInvite));
      },

      revokeInvite(token) {
        const xhr = new XMLHttpRequest();
        xhr.open('DELETE', 'invites/' + encodeURIComponent(token));
        xhr.setRequestHeader('x-passwd', this.password);
        xhr.onload = () => {
          if (xhr.status === 204 || xhr.status === 404) {
            this.error = '';
            this.fetchInvites();
          } else {
            this.error = `${xhr.status} ${xhr.statusText}: ${xhr.responseText}`;
          }
        };
        xhr.onerror = () => {
          this.error = 'Network error: failed to revoke invite.';
        };
        xhr.send();
      },

      expandDb() {
        this.sizeSum = 0;
        this.sum = {};
        Object.keys(this.db).forEach(sid => {
          const files = this.db[sid] || [];
          const bucketSum = {
            firstExpire: Number.MAX_SAFE_INTEGER,
            lastDownload: 0,
            downloads: 0,
            created: Number.MAX_SAFE_INTEGER,
            password: false,
            size: 0
          };
          files.forEach(file => {
            bucketSum.size += Number(file.size) || 0;
            bucketSum.downloads += (+file.metadata.downloadCount || 0);
            if(file.metadata._password) {
              bucketSum.password = true;
            }
            if(+file.metadata.createdAt < bucketSum.created) {
              bucketSum.created = +file.metadata.createdAt;
            }
            if(file.metadata.lastDownload && +file.metadata.lastDownload > bucketSum.lastDownload) {
              bucketSum.lastDownload = +file.metadata.lastDownload;
            }
            if(file.metadata.retention === 'one-time') {
              bucketSum.firstExpire = 'one-time';
              file.expireDate = file.metadata.retention;
            }
            else {
              file.expireDate = +file.metadata.createdAt + (+file.metadata.retention * 1000);
              if(bucketSum.firstExpire > file.expireDate) bucketSum.firstExpire = file.expireDate;
            }
          });
          if (bucketSum.created === Number.MAX_SAFE_INTEGER) bucketSum.created = '';
          if (bucketSum.firstExpire === Number.MAX_SAFE_INTEGER) bucketSum.firstExpire = '-';
          this.sizeSum += bucketSum.size;
          this.$set(this.sum, sid, bucketSum);
        });
      },

      humanFileSize(fileSizeInBytes) {
        let size = Number(fileSizeInBytes);
        if (!Number.isFinite(size) || size <= 0) return '0.00 kB';
        let i = -1;
        const byteUnits = [' kB', ' MB', ' GB', ' TB', 'PB', 'EB', 'ZB', 'YB'];
        do {
          size = size / 1024;
          i++;
        } while(size > 1024);
        return Math.max(size, 0.00).toFixed(2) + byteUnits[i];
      },

    },


  }
</script>
