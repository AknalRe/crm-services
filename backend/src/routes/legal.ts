import { FastifyInstance } from 'fastify';

// Public legal pages (privacy, terms, data deletion), rendered as plain HTML so app reviewers and crawlers can read them
// without running scripts. The operator of this installation can be set with LEGAL_ENTITY_NAME and LEGAL_CONTACT_EMAIL.

const UPDATED_ID = '1 Desember 2026';
const UPDATED_EN = '1 December 2026';

export type LegalPage = 'privacy' | 'terms' | 'data-deletion';

interface Operator {
  name: string;
  email: string;
}

export function legalOperator(env: NodeJS.ProcessEnv = process.env): Operator {
  return {
    name: String(env.LEGAL_ENTITY_NAME || '').trim() || 'Reneo CRM',
    email: String(env.LEGAL_CONTACT_EMAIL || '').trim() || 'aldisao11@gmail.com',
  };
}

type Section = [string, string[]];

interface Doc {
  title: string;
  intro: string;
  sections: Section[];
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function content(page: LegalPage, lang: 'id' | 'en', op: Operator): Doc {
  const id = lang === 'id';
  const contact: Section = id
    ? ['Kontak', [`Pertanyaan atau permintaan tentang data dapat dikirim ke ${op.email}.`]]
    : ['Contact', [`Send questions or data requests to ${op.email}.`]];

  if (page === 'privacy') {
    return id
      ? {
          title: 'Kebijakan Privasi',
          intro: `${op.name} adalah aplikasi untuk mengelola percakapan dan hubungan pelanggan dari WhatsApp, Instagram, Facebook, Threads, dan kanal lain yang dihubungkan oleh pemilik usaha. Halaman ini menjelaskan data yang diproses dan cara menghapusnya.`,
          sections: [
            ['Siapa yang mengendalikan data', [`Setiap usaha yang memakai ${op.name} mengendalikan data pelanggannya sendiri. ${op.name} memproses data itu untuk menjalankan fitur yang diminta usaha tersebut.`]],
            ['Data yang diproses', [
              'Akun pengguna aplikasi: nama, email, peran, dan sandi yang disimpan dalam bentuk hash.',
              'Kontak pelanggan yang dimasukkan atau diterima lewat kanal: nama, nomor, tanggal lahir, alamat, catatan, label, dan foto profil yang dibagikan platform.',
              'Pesan, komentar, lampiran, dan status pengirimannya dari kanal yang dihubungkan.',
              'Data dari akun Meta yang dihubungkan: ID dan nama Halaman atau akun Instagram, token akses, pesan dan komentar yang masuk, serta konten yang Anda terbitkan lewat aplikasi.',
              'Catatan teknis seperti waktu akses dan kesalahan, untuk menjaga layanan berjalan.',
            ]],
            ['Untuk apa data dipakai', [
              'Menampilkan dan membalas pesan serta komentar, menerbitkan konten yang Anda buat, mengirim siaran yang Anda jadwalkan, dan menyusun laporan untuk usaha Anda.',
              'Bila usaha mengaktifkan balasan atau bantuan AI, isi percakapan yang diperlukan dikirim ke penyedia AI yang dipilih usaha tersebut.',
              'Data tidak dijual dan tidak dipakai untuk iklan pihak lain.',
            ]],
            ['Data platform Meta', ['Data yang diperoleh lewat izin Meta hanya dipakai untuk fitur di atas bagi akun yang memberi izin, tidak dibagikan ke pihak lain di luar yang disebut di halaman ini, dan dihapus saat diminta. Anda dapat mencabut akses kapan saja dengan memutus kanal di aplikasi atau lewat pengaturan Integrasi Bisnis di Facebook.']],
            ['Dengan siapa data dibagikan', ['Dengan platform kanal untuk mengirim dan menerima pesan, dengan penyedia server tempat aplikasi berjalan, dengan penyedia AI bila fitur AI diaktifkan, dan bila diwajibkan hukum.']],
            ['Penyimpanan dan keamanan', ['Data disimpan selama akun usaha aktif atau sampai dihapus. Akses dibatasi dengan akun, peran, dan sambungan terenkripsi (HTTPS). Tidak ada sistem yang sepenuhnya bebas risiko.']],
            ['Hak Anda', ['Anda dapat meminta melihat, memperbaiki, atau menghapus data Anda. Cara menghapus dijelaskan di halaman Penghapusan Data. Pelanggan dari suatu usaha dapat menghubungi usaha tersebut atau kami.']],
            contact,
          ],
        }
      : {
          title: 'Privacy Policy',
          intro: `${op.name} is an application for managing customer conversations and relationships from WhatsApp, Instagram, Facebook, Threads and other channels a business connects. This page explains which data is processed and how to delete it.`,
          sections: [
            ['Who controls the data', [`Each business using ${op.name} controls its own customer data. ${op.name} processes it to run the features that business asks for.`]],
            ['Data processed', [
              'Application user accounts: name, email, role, and a hashed password.',
              'Customer contacts entered or received through channels: name, number, birth date, address, notes, labels, and the profile picture the platform shares.',
              'Messages, comments, attachments and their delivery status from connected channels.',
              'Data from connected Meta accounts: Page or Instagram account ID and name, access tokens, incoming messages and comments, and content you publish through the application.',
              'Technical records such as access times and errors, to keep the service running.',
            ]],
            ['How the data is used', [
              'To show and answer messages and comments, publish content you create, send broadcasts you schedule, and produce reports for your business.',
              'When a business turns on AI replies or assistance, the needed conversation content is sent to the AI provider that business chose.',
              'Data is not sold and not used for third-party advertising.',
            ]],
            ['Meta Platform Data', ['Data obtained through Meta permissions is used only for the features above for the account that granted them, is not shared beyond what this page names, and is deleted on request. You can revoke access at any time by disconnecting the channel in the application or through Business Integrations in your Facebook settings.']],
            ['Sharing', ['With the channel platforms to send and receive messages, with the hosting provider the application runs on, with the AI provider when AI features are on, and when required by law.']],
            ['Retention and security', ['Data is kept while the business account is active or until deleted. Access is limited by accounts, roles and encrypted connections (HTTPS). No system is entirely free of risk.']],
            ['Your rights', ['You can ask to see, correct or delete your data. See the Data Deletion page. Customers of a business can contact that business or us.']],
            contact,
          ],
        };
  }

  if (page === 'data-deletion') {
    return id
      ? {
          title: 'Penghapusan Data',
          intro: `Cara menghapus data yang disimpan ${op.name}, termasuk data yang diperoleh dari akun Facebook dan Instagram.`,
          sections: [
            ['Mencabut akses akun Meta', [
              'Di aplikasi: buka Pengaturan, lalu Omnichannel, dan putuskan akun yang ingin dilepas.',
              'Di Facebook: buka Pengaturan dan privasi, Pengaturan, lalu Integrasi Bisnis, pilih aplikasi ini, dan hapus.',
            ]],
            ['Menghapus kontak dan percakapan', ['Pengguna usaha dapat menghapus kontak di menu Kontak. Percakapan dan pesan kontak itu ikut terhapus. Lampiran yang tersimpan dapat dihapus lewat Galeri.']],
            ['Meminta penghapusan', [
              `Kirim email ke ${op.email} dengan subjek "Penghapusan Data". Sebutkan nama usaha atau akun Facebook/Instagram yang dimaksud, atau nomor yang dipakai berkirim pesan.`,
              'Kami memverifikasi bahwa permintaan datang dari pemilik data, lalu menghapusnya paling lambat 30 hari dan mengirim konfirmasi.',
            ]],
            contact,
          ],
        }
      : {
          title: 'Data Deletion',
          intro: `How to delete data stored by ${op.name}, including data obtained from Facebook and Instagram accounts.`,
          sections: [
            ['Revoke access to a Meta account', [
              'In the application: open Settings, then Omnichannel, and disconnect the account.',
              'On Facebook: open Settings and privacy, Settings, then Business Integrations, select this app and remove it.',
            ]],
            ['Delete contacts and conversations', ['Business users can delete contacts in the Contacts menu. The conversations and messages of that contact are deleted with it. Stored attachments can be deleted in the Gallery.']],
            ['Request deletion', [
              `Email ${op.email} with the subject "Data Deletion". Name the business or the Facebook/Instagram account concerned, or the number used for messaging.`,
              'We verify that the request comes from the data owner, delete the data within 30 days and send a confirmation.',
            ]],
            contact,
          ],
        };
  }

  return id
    ? {
        title: 'Ketentuan Layanan',
        intro: `Ketentuan pemakaian ${op.name}. Dengan memakai aplikasi, Anda menyetujui ketentuan ini.`,
        sections: [
          ['Layanan', ['Aplikasi membantu usaha mengelola percakapan, kontak, konten, dan siaran dari kanal yang dihubungkan.']],
          ['Tanggung jawab pengguna', [
            'Menjaga kerahasiaan akun dan membatasi akses tim sesuai peran.',
            'Mematuhi hukum yang berlaku dan aturan tiap platform, termasuk Ketentuan Meta dan WhatsApp.',
            'Hanya mengirim pesan kepada orang yang bersedia menerimanya. Spam, penipuan, dan konten melanggar hukum dilarang.',
          ]],
          ['Platform pihak ketiga', ['Ketersediaan kanal bergantung pada platform masing-masing. Platform dapat membatasi, mengubah, atau menghentikan akses.']],
          ['Ketersediaan dan tanggung jawab', ['Layanan disediakan sebagaimana adanya. Sejauh diizinkan hukum, kami tidak bertanggung jawab atas kerugian tidak langsung akibat gangguan layanan atau tindakan platform pihak ketiga.']],
          ['Pengakhiran', ['Akses dapat dihentikan bila ketentuan ini dilanggar. Anda dapat berhenti kapan saja dan meminta penghapusan data.']],
          ['Perubahan', ['Perubahan ketentuan ditampilkan di halaman ini dengan tanggal pembaruan.']],
          contact,
        ],
      }
    : {
        title: 'Terms of Service',
        intro: `Terms for using ${op.name}. By using the application you agree to them.`,
        sections: [
          ['Service', ['The application helps businesses manage conversations, contacts, content and broadcasts from connected channels.']],
          ['Your responsibilities', [
            'Keep accounts confidential and limit team access by role.',
            'Follow applicable law and the rules of each platform, including the Meta and WhatsApp terms.',
            'Message only people who are willing to receive it. Spam, fraud and unlawful content are forbidden.',
          ]],
          ['Third-party platforms', ['Channel availability depends on each platform, which may limit, change or end access.']],
          ['Availability and liability', ['The service is provided as is. To the extent the law allows, we are not liable for indirect loss caused by service interruption or actions of third-party platforms.']],
          ['Termination', ['Access can be ended when these terms are broken. You can stop at any time and request data deletion.']],
          ['Changes', ['Changes to these terms are published on this page with the update date.']],
          contact,
        ],
      };
}

function renderDoc(doc: Doc, updated: string, updatedLabel: string): string {
  const sections = doc.sections
    .map(([heading, lines]) => {
      const body =
        lines.length > 1
          ? `<ul>${lines.map((l) => `<li>${escapeHtml(l)}</li>`).join('')}</ul>`
          : `<p>${escapeHtml(lines[0])}</p>`;
      return `<h3>${escapeHtml(heading)}</h3>${body}`;
    })
    .join('');
  return `<h2>${escapeHtml(doc.title)}</h2><p class="muted">${updatedLabel} ${updated}</p><p>${escapeHtml(doc.intro)}</p>${sections}`;
}

export function renderLegalPage(page: LegalPage, op: Operator = legalOperator()): string {
  const id = content(page, 'id', op);
  const en = content(page, 'en', op);
  // links stay relative so they also work behind an app gateway prefix
  return `<!doctype html>
<html lang="id">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(`${id.title} | ${op.name}`)}</title>
<meta name="description" content="${escapeHtml(id.intro)}">
<style>
:root{color-scheme:light dark}
body{margin:0;font:15px/1.65 system-ui,-apple-system,"Segoe UI",sans-serif;background:Canvas;color:CanvasText}
main{max-width:42rem;margin:0 auto;padding:24px 16px 64px}
nav{display:flex;flex-wrap:wrap;gap:16px;font-size:13px;margin-bottom:24px}
h1{font-size:15px;margin:0 0 4px}h2{font-size:24px;margin:24px 0 4px}h3{font-size:16px;margin:24px 0 4px}
.muted{opacity:.65;font-size:13px;margin:0 0 12px}
a{color:LinkText}
section + section{border-top:1px solid GrayText;margin-top:48px}
</style>
</head>
<body>
<main>
<h1>${escapeHtml(op.name)}</h1>
<nav aria-label="Legal"><a href="privacy">Kebijakan Privasi</a><a href="terms">Ketentuan Layanan</a><a href="data-deletion">Penghapusan Data</a><a href="#en">English</a></nav>
<section>${renderDoc(id, UPDATED_ID, 'Diperbarui')}</section>
<section id="en" lang="en">${renderDoc(en, UPDATED_EN, 'Updated')}</section>
</main>
</body>
</html>`;
}

export default async function legalRouter(fastify: FastifyInstance) {
  for (const page of ['privacy', 'terms', 'data-deletion'] as const) {
    fastify.get(`/${page}`, async (_req, reply) =>
      reply
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('Cache-Control', 'public, max-age=3600')
        .send(renderLegalPage(page))
    );
  }
}
