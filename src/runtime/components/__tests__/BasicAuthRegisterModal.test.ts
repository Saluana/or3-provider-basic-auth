import { defineComponent } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import BasicAuthRegisterModal from '../BasicAuthRegisterModal.client.vue';

const components = {
  UModal: defineComponent({
    props: { open: { type: Boolean, default: false } },
    template: '<div v-if="open"><slot name="body" /></div>'
  }),
  UFormField: defineComponent({
    props: { label: String, name: String, hint: String },
    template: '<label :data-name="name">{{ label }}<slot /></label>'
  }),
  UForm: defineComponent({
    emits: ['submit'],
    template: '<form @submit.prevent="$emit(\'submit\', $event)"><slot /></form>'
  }),
  UInput: defineComponent({
    props: { modelValue: { type: String, default: '' } },
    emits: ['update:modelValue'],
    template: '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />'
  }),
  UButton: defineComponent({ template: '<button type="submit"><slot /></button>' }),
  UIcon: defineComponent({ template: '<span />' })
};

describe('BasicAuthRegisterModal', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('submits a username and optional contact separately without mail', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ username: true }).mockResolvedValueOnce({ ok: true });
    vi.stubGlobal('$fetch', fetchMock);
    const wrapper = mount(BasicAuthRegisterModal, {
      props: { modelValue: true, initialEmail: 'alice_7' }, global: { components }
    });
    await flushPromises();
    expect(wrapper.get('[data-name="username"] input').element).toHaveProperty('value', 'alice_7');
    await wrapper.get('[data-name="email"] input').setValue('contact@example.com');
    await wrapper.get('[data-name="password"] input').setValue('password-1234');
    await wrapper.get('[data-name="confirmPassword"] input').setValue('password-1234');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    const body = fetchMock.mock.calls[1]![1].body;
    expect(body).toMatchObject({ username: 'alice_7', contactEmail: 'contact@example.com' });
    expect(body).not.toHaveProperty('email');
    expect(wrapper.emitted('registered')).toHaveLength(1);
  });

  it('waits for verification before signaling a completed email registration', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ username: false })
      .mockResolvedValueOnce({ verificationRequired: true, challenge: 'pending' })
      .mockRejectedValueOnce({ statusCode: 429 })
      .mockResolvedValueOnce({ ok: true });
    vi.stubGlobal('$fetch', fetchMock);
    const wrapper = mount(BasicAuthRegisterModal, {
      props: { modelValue: true, initialEmail: 'new@example.com' }, global: { components }
    });
    await flushPromises();
    await wrapper.get('[data-name="password"] input').setValue('password-1234');
    await wrapper.get('[data-name="confirmPassword"] input').setValue('password-1234');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(wrapper.emitted('registered')).toBeUndefined();
    await wrapper.get('[data-name="code"] button').trigger('click');
    await flushPromises();
    expect(fetchMock.mock.calls[2]![1].body.challenge).toBeUndefined();
    await wrapper.get('[data-name="code"] input').setValue('01234567');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(fetchMock.mock.calls[3]![1].body).toMatchObject({ challenge: 'pending', code: '01234567' });
    expect(wrapper.emitted('registered')).toHaveLength(1);
  });

  // An invite link used to open a form whose token field was empty and
  // labelled optional, so invite-only registration failed.
  it('fills in and sends the token from an invite link', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true }));
    vi.stubGlobal('$fetch', fetchMock);
    const wrapper = mount(BasicAuthRegisterModal, {
      props: { modelValue: false, inviteToken: 'link-token' },
      global: { components }
    });
    await wrapper.setProps({ modelValue: true });
    const field = wrapper.get('[data-name="inviteToken"]');
    expect(field.text()).toBe('Invite code (from your invite link)');
    expect((field.get('input').element as HTMLInputElement).value).toBe('link-token');

    const inputs = wrapper.findAll('input:not([readonly])');
    await inputs[0]!.setValue('new@example.com');
    await inputs[2]!.setValue('long enough password');
    await inputs[3]!.setValue('long enough password');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith('/api/basic-auth/register', expect.objectContaining({
      body: expect.objectContaining({ inviteToken: 'link-token' })
    }));
  });

  it('keeps the optional field empty without an invite link', async () => {
    vi.stubGlobal('$fetch', vi.fn(async () => ({ username: true })));
    const wrapper = mount(BasicAuthRegisterModal, { props: { modelValue: true }, global: { components } });
    const field = wrapper.get('[data-name="inviteToken"]');
    expect(field.text()).toBe('Invite code (optional)');
    expect((field.get('input').element as HTMLInputElement).value).toBe('');
  });
});
