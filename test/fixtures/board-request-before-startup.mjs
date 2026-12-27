import { request } from "node:http";
import { Server } from "node:net";

const listen = Server.prototype.listen;
Server.prototype.listen = function (options, ready) {
  return Reflect.apply(listen, this, [
    options,
    () => {
      const post = request(
        {
          host: "127.0.0.1",
          port: this.address().port,
          method: "POST",
          path: "/channels",
          headers: {
            host: "board.example.test",
            authorization: `Bearer ${process.env.FORGE_BOARD_TOKEN}`,
            "content-type": "application/json",
          },
        },
        (response) => response.resume().once("end", ready),
      );
      post.end(JSON.stringify({ path: "first" }));
    },
  ]);
};
