export const Tobii = {
  async fromUsb () {
    process.send({ type: "fake-usb-open", pid: process.pid });
    if (process.env.TOBIIFREE_TEST_HOLD === "open") await new Promise((resolve) => process.once("message", resolve));
    return {
      subscribeToGaze () {},
      async close () {
        if (process.env.TOBIIFREE_TEST_HOLD !== "close") return;
        process.send({ type: "fake-usb-close", pid: process.pid });
        await new Promise((resolve) => process.once("message", resolve));
      }
    };
  }
};
