begin;

create extension if not exists pgtap with schema extensions;
set search_path = public, extensions;

select plan(12);

select has_table('public', 'whatsapp_contacts', 'whatsapp_contacts exists');
select has_table('public', 'whatsapp_link_codes', 'whatsapp_link_codes exists');
select has_table('public', 'whatsapp_sessions', 'whatsapp_sessions exists');
select has_table('public', 'whatsapp_inbound_messages', 'whatsapp_inbound_messages exists');
select has_table('public', 'whatsapp_outbound_messages', 'whatsapp_outbound_messages exists');

select is(
  (select count(*)::int from pg_class
    where oid in (
      'public.whatsapp_contacts'::regclass,
      'public.whatsapp_link_codes'::regclass,
      'public.whatsapp_sessions'::regclass,
      'public.whatsapp_inbound_messages'::regclass,
      'public.whatsapp_outbound_messages'::regclass
    ) and relrowsecurity),
  5,
  'every WhatsApp table has RLS enabled'
);

select is(
  (select count(*)::int from information_schema.role_table_grants
    where table_schema = 'public'
      and table_name like 'whatsapp\_%'
      and grantee in ('anon', 'authenticated')),
  0,
  'anon and authenticated have no direct grants on WhatsApp tables'
);

select lives_ok(
  $$insert into public.whatsapp_contacts (wa_id) values ('2348012345678')$$,
  'a bare contact is accepted'
);

select throws_ok(
  $$insert into public.whatsapp_contacts (wa_id) values ('+234 801 234')$$,
  '23514',
  null,
  'wa_id must be digits only'
);

select throws_ok(
  $$update public.whatsapp_contacts set linked_at = now() where wa_id = '2348012345678'$$,
  '23514',
  null,
  'linked_at without a user_id is rejected'
);

select lives_ok(
  $$insert into public.whatsapp_link_codes (wa_id, code_hash, expires_at)
    values ('2348012345678', repeat('a', 64), now() + interval '10 minutes')$$,
  'a link code row is accepted'
);

select throws_ok(
  $$insert into public.whatsapp_link_codes (wa_id, code_hash, expires_at)
    values ('2348012345678', repeat('a', 64), now() + interval '10 minutes')$$,
  '23505',
  null,
  'a code hash can never be issued twice'
);

select * from finish();
rollback;
