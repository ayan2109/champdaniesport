import 'dotenv/config';
const t = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim().replace(/^["']|["']$/g, '');
console.log('token loaded:', t.length > 0, '| contains whitespace:', /\s/.test(t));
const W = '2070312730297992';
const paths = [
  `/${W}/message_templates?fields=name,language,status,category&limit=50`,
  `/${W}/phone_numbers?fields=id,display_phone_number`
];
for (const p of paths) {
  const r = await fetch('https://graph.facebook.com/v23.0' + p, { headers: { authorization: 'Bearer ' + t } });
  console.log('\n' + r.status, (await r.text()).slice(0, 3000));
}
