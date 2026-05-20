"use strict";

import { UsersClient, Client, type Users } from "@xdevplatform/xdk";
import { parseArgs } from "node:util";
import { existsSync } from "node:fs";
import schedule from "node-schedule";
import fs from "fs/promises";
import crypto from "node:crypto";
import grammy, { Bot } from "grammy";

interface ExtractedTweetData {
    /**
     * The ID of the tweet, of course.
     */
    ID: string;
    /**
     * Whatever text is in the tweet.
     */
    Text: string;
    /**
     * The created time of the tweet.
     */
    Timestamp: string;
    /**
     * An array contain links to the media attached to the tweet.
     */
    Media: string[];
    RetweetLinks: string[];
    /**
     * Whether the tweet has a video.
     */
    HasVideo: boolean;
}

interface CLArgs {
    /**
     * Specify at which hour of the day to run the script, will be ingnored if Inf is false. Default: 9.
     */
    RunHour: number;
    /**
     * Specify at which minute of the hour to run the script, will be ingnored if Inf is false. Default: 0.
     */
    RunMinute: number;
    /**
     * Whether to fetch posts immediately after running. Note: Could cause timeout if the current run time is close enough to the start of a fetch cycle. Default: false.
     */
    Immediate: boolean;
    /**
     * Whether to run this indefinitely. Default: false.
     */
    Inf: boolean;
}

interface Data {
    MaxResult: number;
    TwitterToken: string;
    BotToken: string;
    AccountHandle: string;
    ChatID: string;
}

const LoadOptions = async (): Promise<Data> => {
    try {
        const Options: Data = JSON.parse(await fs.readFile("data.json", { encoding: "utf-8" }));      
        const RequiredKeys: string[] = ["XToken", "BotToken", "AccountHandle", "ChatID"];
        const OptionsKeys: string[] = Object.keys(Options);
        const Missing: string[] = RequiredKeys.filter((Key: string): boolean => !OptionsKeys.includes(Key));
    
        if(Missing.length > 0) {
            process.exit(-1);
        }

        return Options;
    }
    catch {
        process.exit(-1);
    }
};

const Fetch = async (Client: UsersClient, User: Users.GetByUsernameResponse, Options: Data): Promise<Users.GetPostsResponse> => {
    const UserID: string | undefined = User.data?.id;

    if(UserID === undefined)
        process.exit(-1);

    const Now: Date = new Date();
    const Yesterday = new Date(Now.toString());
    Yesterday.setDate(Yesterday.getDate() - 1);

    const Response: Users.GetPostsResponse = await Client.getPosts(UserID, { 
        maxResults: Options.MaxResult, 
        startTime: Yesterday.toISOString(), 
        endTime: Now.toISOString(),
        userFields: ["username"],
        tweetFields: ["created_at", "entities", "text", "note_tweet", "referenced_tweets"],
        expansions: ["attachments.media_keys", "referenced_tweets.id", "referenced_tweets.id.author_id"],
        mediaFields: ["url", "preview_image_url", "type"]
    });

    return Response;
};

const ExtractTweetData = (Tweets: Users.GetPostsResponse): ExtractedTweetData[] => {
    const Output: ExtractedTweetData[] = [];
    const TweetLookUp = CreateLookUp(Tweets.includes?.tweets, (Tweet) => Tweet.id as string);
    const MediaLookUp = CreateLookUp(Tweets.includes?.media, (Media) => Media.mediaKey as string);
    const UserLookUp =  CreateLookUp(Tweets.includes?.users, (User) => User.id as string);
    
    if(!Tweets.data)
        return Output;

    for(const Tweet of Tweets.data) {
        const RetweetLinks: string[] = [];
        for(const Ref of Tweet.referencedTweets ?? []) {
            const ReferencedTweet = TweetLookUp[Ref.id];

            if(!ReferencedTweet.id)
                continue;

            if(ReferencedTweet.authorId) 
                RetweetLinks.push(`https://x.com/${UserLookUp[ReferencedTweet.authorId].username}/status/${ReferencedTweet.id}`);
            else RetweetLinks.push(`https://x.com/i/web/status/${ReferencedTweet.id}`);
        }

        let Text: string; 

        if(Tweet.noteTweet) 
            Text = Tweet.noteTweet.text;
        else Text = Tweet.text ?? "";

        if(Tweet.entities) {
            if(Tweet.entities.urls) {
                for(const URL of Tweet.entities.urls) {
                    const tcoURL = URL.url;
                    const Expanded = URL.expandedUrl;
                    Text = Text.replaceAll(tcoURL, Expanded);
                }
            }
            
            if(Tweet.entities.mentions) {
                for(const Mention of Tweet.entities.mentions) {
                    const Username = Mention.username;
                    Text = Text.replaceAll(`@${Username}`, `https://x.com/${Username}`);
                }
            }
        }

        const URLS: string[] = [];
        let HasVideo: boolean = false;
        if(Tweet.attachments && Tweet.attachments.mediaKeys) {
            for(const Key of Tweet.attachments.mediaKeys) {
                if(MediaLookUp[Key]) {
                    const Media = MediaLookUp[Key];

                    if(!Media) {
                        continue;
                    }

                    if(Media.type === "photo" && "url" in Media) {
                        URLS.push(Media.url as string);
                    }

                    if((Media.type === "video" || Media.type === "animated_gif") && "previewImageUrl" in Media) {
                        URLS.push(Media.previewImageUrl as string);
                        HasVideo = true;
                    }
                }
            }
        }

        const Datestamp: Date = new Date(Tweet.createdAt ?? Date.now());
        const Timestamp: string = Datestamp.toLocaleString();

        Output.push({
            ID: Tweet.id ?? "",
            Text: Text,
            Media: URLS,
            HasVideo,
            Timestamp,
            RetweetLinks
        });
    }

    return Output;
};

const FormatMessage = (Tweet: ExtractedTweetData, AccountHandle: string): string => `${Tweet.Text}

[Timestamp] ${Tweet.Timestamp}
[Link] https://x.com/${AccountHandle}/${Tweet.ID}
[Video] ${Tweet.HasVideo ? "Yes" : "None"}
[Retweet] ${Tweet.RetweetLinks.length > 0 ? Tweet.RetweetLinks.join(" ") : "None"}`;

const CreateLookUp = <K extends string | number | symbol, T>(Items: T[] | undefined, GetKey: (Item: T) => K) => 
    Items ? Object.fromEntries(Items.map((Item: T): [K, T] => [GetKey(Item), Item])) : {} as Record<K, T>;

const IsNumber = (Value: string): boolean => /^-?\d+(\.\d+)?$/.test(Value);

const GenerateUniqueUUID = (Prerequisite: (UUID: string) => boolean): string => {
    let UUID: string;

    do {
        UUID = crypto.randomUUID();
    } while(Prerequisite(UUID));

    return UUID;
};

const WriteLog = async (Data: any): Promise<void> => {
    await fs.mkdir("logs", { recursive: true });
    const Now: Date = new Date();
    await fs.writeFile(`log-${Now.toDateString()}-${GenerateUniqueUUID((UUID: string): boolean => existsSync(`log-${Now.toDateString()}-${UUID}`))}`, Data as string, { encoding: "utf-8" });
};

const Main = async (): Promise<void> => {
    const Data: Data = await LoadOptions();
    const TwitterClient: Client = new Client({ bearerToken: Data.TwitterToken });
    const User: Users.GetByUsernameResponse = await TwitterClient.users.getByUsername(Data.AccountHandle);
    const UserClient: UsersClient = new UsersClient(TwitterClient);
    const Tweet: Users.GetPostsResponse = await Fetch(UserClient, User, Data);
    const ExtractedTweets: ExtractedTweetData[] = ExtractTweetData(Tweet);
    const Bot: grammy.Bot = new grammy.Bot(Data.BotToken);

    for(const Tweet of ExtractedTweets) {
        const Caption: string = FormatMessage(Tweet, Data.AccountHandle);
        if(Tweet.Media) {
            const MediaGroup: { type: "photo" | "video", media: string, caption?: string }[] = [...Tweet.Media.entries()].map(
                ([Index, Item]) => Index == 0 ? { type: "photo", media: Item, caption: Caption } : { type: "photo", media: Item }
            );
            await Bot.api.sendMediaGroup(Data.ChatID, MediaGroup);
        }
        else await Bot.api.sendMessage(Data.ChatID, Caption);
    }
};

const Args: CLArgs = ((): CLArgs => {
    const Output: CLArgs = {
        RunHour: 0,
        RunMinute: 0,
        Immediate: false,
        Inf: false
    };

    const { values, positionals } = parseArgs({ 
        args: process.argv.slice(2),
        options: {
            MaxResult: { type: "string", default: "100" },
            RunHour: { type: "string", default: "9" },
            RunMinute: { type: "string", default: "0" },
            Immediate: { type: "boolean", default: false },
            Inf: { type: "boolean", default: true }
        }
    });

    const NumericKeys = ["RunHour", "RunMinute"] as const;
    const BooleanKeys = ["Immediate", "Inf"] as const;

    for(const Key of NumericKeys) {
        if(!IsNumber(values[Key]) || typeof Key !== "string")
            process.exit(-1);

        Output[Key] = Math.floor(Number(values[Key]));
    }

    for(const Key of BooleanKeys) 
        Output[Key] = values[Key];

    return Output;
})();

process.on("uncaughtException", async (Error: Error): Promise<void> => {
    await WriteLog(Error);
    process.exit(-1);
});
process.on("unhandledRejection", async (Reason): Promise<void> => {
    await WriteLog(Reason);
    process.exit(-1);
});

if(Args.Immediate || !Args.Inf) {
    Main();
}

if(!Args.Inf) {
    process.exit(0);
}

schedule.scheduleJob(`${Args.RunMinute} ${Args.RunHour} * * *`, Main);