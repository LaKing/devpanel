export const name = 'fixture: the next suite'

export default async function (t) {
  t.ok('still runs with its original environment', process.env.DENIED_SOCKET !== 'leaked' && process.env.DEVPANEL_TEST_LEAK !== 'leaked')
}
