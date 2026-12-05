import express, { Express, Request, Response } from "express";
import { startUdpServer } from "./apn-server";
import logger, { evt } from "./utils/logger";

async function healthMethod(req: Request, res: Response) {
    res.send("OK3");
}

const webserver: Express = express();
webserver.route("/health").get(healthMethod);
// webserver.route("/devmsg").get(sendMessageToDevice);

// initDb();
// initMongoose();

// TODO: extract to a separate file
webserver.listen(8080, () => {
    logger.info("Web server running on 8080", evt("server"));
});

startUdpServer();
logger.info("udpsrv started, v1.15", evt("server"));
