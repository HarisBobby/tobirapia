// Filter kata kasar. Tambah kata di daftar ini, pisahkan dengan spasi.
const KASAR = ('anjing anjg ajg anj anjir anjrit anjay asu bajingan bangsat bgst bangke brengsek kampret keparat babi monyet ' +
  'goblok goblog gblk tolol bego idiot tai taik kontol kntl kontl memek mmk pepek puki pukimak kimak pantek peler pler itil ' +
  'jembut jmbt tempik titit toket silit ngentot ngentod entot ngtd ngewe colmek coli bokep sange lonte pelacur perek bencong ' +
  'jancok jancuk dancok matamu fuck shit bitch').split(' ');
const LEET = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't', 8: 'b', '@': 'a', $: 's' };
// huruf berulang diringkas, jadi "anjiiing" sama dengan "anjing"
const ringkas = s => s.replace(/(.)\1+/g, '$1');
const POLA = new RegExp('^(?:' + KASAR.map(ringkas).join('|') + ')(?:nya|mu|ku|lu|lo|lah|an|in|k)?$');
function kotor(kata) {
  if (!/[a-z]/i.test(kata)) return false;
  const k = kata.toLowerCase().replace(/[0134578@$]/g, c => LEET[c] || c).replace(/[^a-z]/g, '');
  return POLA.test(ringkas(k));
}
function bersih(teks) {
  const t = String(teks).normalize('NFKC').replace(/[​-‍⁠﻿]/g, '');
  const hasil = t
    // huruf dipisah-pisah: "a n j i n g", "k.o.n.t.o.l"
    .replace(/(?<![a-z0-9@$])(?:[a-z0-9@$][ .\-_*]+){2,}[a-z0-9@$](?![a-z0-9@$])/gi, m => kotor(m) ? '***' : m)
    .replace(/[a-z0-9@$]+(?:[.\-_*]+[a-z0-9@$]+)*/gi, m => kotor(m) || m.split(/[.\-_*]+/).some(kotor) ? '***' : m);
  return hasil === t ? String(teks) : hasil; // teks bersih (termasuk Jepang) tidak diubah
}
if (typeof module !== 'undefined') module.exports = bersih;
